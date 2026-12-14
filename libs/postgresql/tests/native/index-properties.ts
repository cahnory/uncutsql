// Index storage parameters, tablespace and operator class parameters of CREATE INDEX (ADR 0056
// Decisions 2 and 3, PGT-06): the replay, written back by `fromDatabaseSchema`, gives PostgreSQL's
// catalog, and the refusals carry PostgreSQL's messages. Registered by `native.test.ts`.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const setup = "CREATE TABLE t (a integer, b text, c int4range, d text[], e integer);\n";

/** What the catalog shows for the index `i`, besides its definition. */
interface Row {
  columnOptions?: readonly { column: number; options: readonly string[] }[] | null;
  parameters?: readonly string[] | null;
  tablespace?: string | null;
}

/**
 * Each form, with the `reloptions`, tablespace and column options PostgreSQL stores for it. The
 * `WITH` lists are in the order the model writes (sorted), since the definition text keeps it.
 */
const forms: readonly (readonly [name: string, sql: string, row: Row])[] = [
  [
    "btree, values as PostgreSQL stores them",
    "CREATE INDEX i ON t (a) WITH (deduplicate_items = off, fillfactor = '70', vacuum_cleanup_index_scale_factor = 1.5)",
    {
      parameters: [
        "deduplicate_items=off",
        "fillfactor=70",
        "vacuum_cleanup_index_scale_factor=1.5",
      ],
    },
  ],
  [
    "a bare name is true",
    "CREATE INDEX i ON t (a) WITH (deduplicate_items)",
    {
      parameters: ["deduplicate_items=true"],
    },
  ],
  [
    "an integer written as a float",
    "CREATE INDEX i ON t (a) WITH (fillfactor = 1.5e1)",
    {
      parameters: ["fillfactor=1.5e1"],
    },
  ],
  [
    "hash",
    "CREATE INDEX i ON t USING hash (a) WITH (fillfactor = 20)",
    {
      parameters: ["fillfactor=20"],
    },
  ],
  [
    "gist, an unquoted enum value",
    "CREATE INDEX i ON t USING gist (c) WITH (buffering = ON, fillfactor = 40)",
    { parameters: ["buffering=on", "fillfactor=40"] },
  ],
  [
    "spgist",
    "CREATE INDEX i ON t USING spgist (b) WITH (fillfactor = 30)",
    {
      parameters: ["fillfactor=30"],
    },
  ],
  [
    "gin",
    "CREATE INDEX i ON t USING gin (d) WITH (fastupdate = off, gin_pending_list_limit = 64)",
    { parameters: ["fastupdate=off", "gin_pending_list_limit=64"] },
  ],
  [
    "brin",
    "CREATE INDEX i ON t USING brin (a) WITH (autosummarize = true, pages_per_range = 128)",
    { parameters: ["autosummarize=true", "pages_per_range=128"] },
  ],
  ["TABLESPACE pg_default is the default", "CREATE INDEX i ON t (a) TABLESPACE pg_default", {}],
  [
    "operator class parameters, in written order",
    "CREATE INDEX i ON t USING brin (a int4_bloom_ops(n_distinct_per_range = 16, false_positive_rate = 0.05))",
    {
      columnOptions: [
        { column: 1, options: ["n_distinct_per_range=16", "false_positive_rate=0.05"] },
      ],
    },
  ],
  [
    "operator class parameters, an octal integer and a quoted value",
    "CREATE INDEX i ON t USING brin (a int4_minmax_multi_ops(values_per_range = 0100), e int4_minmax_multi_ops(values_per_range = '32'))",
    {
      columnOptions: [
        { column: 1, options: ["values_per_range=100"] },
        { column: 2, options: ["values_per_range=32"] },
      ],
    },
  ],
  [
    "every clause",
    "CREATE UNIQUE INDEX IF NOT EXISTS i ON t USING btree (a int4_ops DESC NULLS LAST, e) INCLUDE (b) NULLS NOT DISTINCT WITH (fillfactor = 70) TABLESPACE pg_default WHERE a > 0",
    { parameters: ["fillfactor=70"] },
  ],
  [
    "every clause, with operator class parameters",
    "CREATE INDEX i ON t USING brin (a int4_minmax_multi_ops(values_per_range = 16)) WITH (pages_per_range = 8) TABLESPACE pg_default WHERE a > 0",
    {
      columnOptions: [{ column: 1, options: ["values_per_range=16"] }],
      parameters: ["pages_per_range=8"],
    },
  ],
];

/** Statements PostgreSQL refuses with SQLSTATE 22023; replay refuses them with its message. */
const refusals: readonly (readonly [name: string, sql: string])[] = [
  ["a missing parameter", "CREATE INDEX i ON t (a) WITH (nope = 1)"],
  ["a heap parameter", "CREATE INDEX i ON t (a) WITH (autovacuum_enabled = true)"],
  ["a parameter of another method", "CREATE INDEX i ON t USING hash (a) WITH (deduplicate_items)"],
  ["a gin parameter on btree", "CREATE INDEX i ON t (a) WITH (fastupdate = on)"],
  ["a namespace", "CREATE INDEX i ON t (a) WITH (toast.fillfactor = 70)"],
  ["oids", "CREATE INDEX i ON t (a) WITH (oids = false)"],
  ["a quoted name", `CREATE INDEX i ON t (a) WITH ("Fillfactor" = 70)`],
  ["a repeated parameter", "CREATE INDEX i ON t (a) WITH (fillfactor = 70, fillfactor = 80)"],
  ["fillfactor below its range", "CREATE INDEX i ON t (a) WITH (fillfactor = 9)"],
  ["fillfactor above its range", "CREATE INDEX i ON t USING hash (a) WITH (fillfactor = 101)"],
  ["an integer that is not", "CREATE INDEX i ON t (a) WITH (fillfactor = 'abc')"],
  ["a boolean that is not", "CREATE INDEX i ON t (a) WITH (deduplicate_items = 'x')"],
  ["a boolean given an integer", "CREATE INDEX i ON t (a) WITH (deduplicate_items = 10)"],
  ["an enum that is not", "CREATE INDEX i ON t USING gist (c) WITH (buffering = 'x')"],
  [
    "gin_pending_list_limit below 64",
    "CREATE INDEX i ON t USING gin (d) WITH (gin_pending_list_limit = 63)",
  ],
  ["pages_per_range below 1", "CREATE INDEX i ON t USING brin (a) WITH (pages_per_range = 0)"],
  [
    "pages_per_range above 131072",
    "CREATE INDEX i ON t USING brin (a) WITH (pages_per_range = 131073)",
  ],
  ["pages_per_range as a bare name", "CREATE INDEX i ON t USING brin (a) WITH (pages_per_range)"],
  [
    "a negative cleanup scale factor",
    "CREATE INDEX i ON t (a) WITH (vacuum_cleanup_index_scale_factor = -1)",
  ],
  [
    "a cleanup scale factor above its range",
    "CREATE INDEX i ON t (a) WITH (vacuum_cleanup_index_scale_factor = 1e11)",
  ],
];

const rejected = async (client: { query: (sql: string) => Promise<unknown> }, sql: string) =>
  (await client.query(sql).then(
    () => assert.fail(`${sql} was accepted`),
    (error: unknown) => error,
  )) as { code: string; message: string };

export const indexPropertiesTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql, expected] of forms) {
    native(
      `index properties: ${name}, replayed and written back, give the catalog of the SQL`,
      () =>
        server.withDatabase(async (client) => {
          await client.query(setup + sql);
          const direct = await catalogSnapshot(client);
          const row = direct.indexes.find((item) => (item as { name: string }).name === "i");
          assert.deepEqual(
            { ...(row as object), definition: undefined, nullsNotDistinct: undefined },
            {
              columnOptions: null,
              definition: undefined,
              dependsOn: null,
              name: "i",
              nullsNotDistinct: undefined,
              parameters: null,
              schema: "public",
              statistics: null,
              table: "t",
              tablespace: null,
              ...expected,
            },
          );
          const written = await throughModel(setup + sql);
          await server.withDatabase(async (other) => {
            await other.query(written);
            assert.deepEqual(await catalogSnapshot(other), direct, written);
          });
        }),
    );
  }

  for (const [name, sql] of refusals) {
    native(`index properties: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        await client.query(setup);
        const refusal = await rejected(client, sql);
        assert.equal(refusal.code, "22023");
        const error = (await Effect.runPromise(
          Effect.flip(replay(setup + sql)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => [item.code, item.message]),
          [["IncompatibleChange", `CREATE INDEX public.i: ${refusal.message}`]],
        );
      }),
    );
  }

  native("index properties: operator class parameters are not checked", () =>
    server.withDatabase(async (client) => {
      await client.query(setup);
      // PostgreSQL refuses each of them (22023); replay records them as written (Decision 3.3).
      for (const sql of [
        "CREATE INDEX i ON t (a int4_ops(zeta = 1))",
        "CREATE INDEX i ON t USING brin (a int4_bloom_ops(zeta = 1))",
      ]) {
        assert.equal((await rejected(client, sql)).code, "22023");
        const model = await Effect.runPromise(replay(setup + sql));
        assert.equal(model.tables[0]!.indexes!.length, 1);
      }
    }),
  );

  native("index properties: a tablespace is a property of the index", () =>
    server.withDatabase(async (client) => {
      const directory = await mkdtemp(join(tmpdir(), "uncutsql-index-tablespace-"));
      const space = `uncutsql_its_${process.pid}`;
      try {
        await client.query(`CREATE TABLESPACE ${space} LOCATION '${directory}'`);
        const sql = `${setup}CREATE INDEX i ON t (a) WITH (fillfactor = 70) TABLESPACE ${space}`;
        await client.query(sql);
        const direct = await catalogSnapshot(client);
        const row = direct.indexes.find((item) => (item as { name: string }).name === "i");
        assert.equal((row as { tablespace: string }).tablespace, space);
        const written = await throughModel(sql);
        await client.query("DROP TABLE t");
        await client.query(written);
        assert.deepEqual(await catalogSnapshot(client), direct, written);
        await client.query("DROP TABLE t");
      } finally {
        await client.query(`DROP TABLESPACE IF EXISTS ${space}`).catch(() => undefined);
        await rm(directory, { force: true, recursive: true });
      }
    }),
  );
};
