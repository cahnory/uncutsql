// Table properties of CREATE TABLE and CREATE TABLE … AS (ADR 0056 Decisions 2 and 3, PGT-03): the
// replay, written back by `fromDatabaseSchema`, gives PostgreSQL's catalog, and the refusals carry
// PostgreSQL's messages. Registered by `native.test.ts`.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { SchemaDiffError } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema } from "../../src/index.ts";
import { trivia } from "../../src/tokens.ts";
import { withoutDeclarations, withRoles } from "../declared-roles.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const documentCodec = document(schema, trivia);

export const replay = (sql: string) =>
  Effect.flatMap(dialect.parse(withRoles(sql)), (ast) => dialect.toDatabaseSchema(ast, "after"));

/** The SQL the model of `sql` writes back. */
export const throughModel = (sql: string): Promise<string> =>
  Effect.runPromise(
    Effect.flatMap(replay(sql), (model) =>
      Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), documentCodec.encode),
    ).pipe(Effect.map(withoutDeclarations)),
  );

const source = "CREATE TABLE s (a integer, b text);\n";

/** Each property, with the `tables` row PostgreSQL's catalog shows for the table `t`. */
const properties: readonly (readonly [
  name: string,
  sql: string,
  row: { accessMethod?: string; parameters?: string[]; persistence?: string; tablespace?: null },
])[] = [
  ["UNLOGGED", "CREATE UNLOGGED TABLE t (a integer)", { persistence: "u" }],
  ["USING heap is the default", "CREATE TABLE t (a integer) USING heap", { accessMethod: "heap" }],
  [
    "WITH, a bare name is true",
    "CREATE TABLE t (a integer) WITH (autovacuum_enabled)",
    { parameters: ["autovacuum_enabled=true"] },
  ],
  [
    "WITH, values as PostgreSQL stores them",
    "CREATE TABLE t (a integer, b text) WITH (fillfactor = '70', autovacuum_enabled = off, autovacuum_vacuum_scale_factor = 0.10, user_catalog_table = 'TRUE', parallel_workers = 1.5, log_autovacuum_min_duration = -1, vacuum_index_cleanup = ON, autovacuum_freeze_max_age = +100000, toast.autovacuum_enabled = false, toast.vacuum_truncate = no)",
    {
      parameters: [
        "autovacuum_enabled=off",
        "autovacuum_freeze_max_age=100000",
        "autovacuum_vacuum_scale_factor=0.10",
        "fillfactor=70",
        "log_autovacuum_min_duration=-1",
        "parallel_workers=1.5",
        "toast.autovacuum_enabled=false",
        "toast.vacuum_truncate=no",
        "user_catalog_table=TRUE",
        "vacuum_index_cleanup=on",
      ],
    },
  ],
  ["WITHOUT OIDS has no effect", "CREATE TABLE t (a integer) WITHOUT OIDS", {}],
  ["WITH (oids = false) has no effect", "CREATE TABLE t (a integer) WITH (oids = false)", {}],
  [
    "TABLESPACE pg_default is the default",
    "CREATE TABLE t (a integer) TABLESPACE pg_default",
    { tablespace: null },
  ],
  [
    "every trailing clause",
    "CREATE UNLOGGED TABLE IF NOT EXISTS t (a integer, b text) USING heap WITH (fillfactor = 70, toast.autovacuum_enabled = false) TABLESPACE pg_default",
    { parameters: ["fillfactor=70", "toast.autovacuum_enabled=false"], persistence: "u" },
  ],
  [
    "CREATE TABLE AS, UNLOGGED",
    `${source}CREATE UNLOGGED TABLE t AS SELECT a FROM s`,
    { persistence: "u" },
  ],
  [
    "CREATE TABLE AS, every clause",
    `${source}CREATE UNLOGGED TABLE t USING heap WITH (fillfactor = 70) TABLESPACE pg_default AS SELECT a, b FROM s WITH NO DATA`,
    { parameters: ["fillfactor=70"], persistence: "u" },
  ],
  ["SELECT INTO UNLOGGED", `${source}SELECT a INTO UNLOGGED t FROM s`, { persistence: "u" }],
  ["CREATE TABLE AS, WITHOUT OIDS", `${source}CREATE TABLE t WITHOUT OIDS AS SELECT a FROM s`, {}],
];

export const tablePropertiesTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql, expected] of properties) {
    native(
      `table properties: ${name}, replayed and written back, give the catalog of the SQL`,
      () =>
        server.withDatabase(async (client) => {
          await client.query(sql);
          const direct = await catalogSnapshot(client);
          const row = direct.tables.find((item) => (item as { name: string }).name === "t");
          assert.deepEqual(row, {
            accessMethod: "heap",
            clusterOn: null,
            forceRowSecurity: null,
            name: "t",
            owner: null,
            parameters: [],
            persistence: "p",
            replicaIdentity: null,
            rowSecurity: null,
            schema: "public",
            tablespace: null,
            ...expected,
          });
          const written = await throughModel(sql);
          await server.withDatabase(async (other) => {
            await other.query(written);
            assert.deepEqual(await catalogSnapshot(other), direct, written);
          });
        }),
    );
  }

  const refusals: readonly (readonly [string, string])[] = [
    ["a missing parameter", "CREATE TABLE t (a integer) WITH (nope = 1)"],
    ["a namespace", "CREATE TABLE t (a integer) WITH (foo.nope = 1)"],
    [
      "a heap parameter in the toast namespace",
      "CREATE TABLE t (a integer) WITH (toast.fillfactor = 70)",
    ],
    ["a quoted name", `CREATE TABLE t (a integer) WITH ("Fillfactor" = 70)`],
    ["a value below its range", "CREATE TABLE t (a integer) WITH (fillfactor = 5)"],
    ["a negative value", "CREATE TABLE t (a integer) WITH (fillfactor = -70)"],
    [
      "a value above its range",
      "CREATE TABLE t (a integer) WITH (autovacuum_vacuum_cost_delay = 101)",
    ],
    [
      "toast_tuple_target above its range",
      "CREATE TABLE t (a integer) WITH (toast_tuple_target = 8161)",
    ],
    ["a repeated parameter", "CREATE TABLE t (a integer) WITH (fillfactor = 70, fillfactor = 80)"],
    ["an integer that is not", "CREATE TABLE t (a integer) WITH (fillfactor = 'abc')"],
    [
      "an integer beyond 32 bits",
      "CREATE TABLE t (a integer) WITH (autovacuum_vacuum_threshold = 2147483648)",
    ],
    ["a boolean that is not", "CREATE TABLE t (a integer) WITH (autovacuum_enabled = 'abc')"],
    ["a boolean given a float", "CREATE TABLE t (a integer) WITH (autovacuum_enabled = 1e0)"],
    ["an enum that is not", "CREATE TABLE t (a integer) WITH (vacuum_index_cleanup = 'abc')"],
    [
      "a real that is not",
      "CREATE TABLE t (a integer) WITH (autovacuum_vacuum_scale_factor = 'abc')",
    ],
    [
      "a real out of its range",
      "CREATE TABLE t (a integer) WITH (autovacuum_vacuum_scale_factor = 101)",
    ],
    [
      "a real that overflows",
      "CREATE TABLE t (a integer) WITH (autovacuum_vacuum_scale_factor = 1e400)",
    ],
    ["oids = true", "CREATE TABLE t (a integer) WITH (oids = true)"],
    ["oids without a value", "CREATE TABLE t (a integer) WITH (oids)"],
    ["a bad oids value", "CREATE TABLE t (a integer) WITH (oids = 'maybe')"],
    [
      "a table AS with a missing parameter",
      `${source}CREATE TABLE t WITH (nope) AS SELECT a FROM s`,
    ],
    [
      "a table AS with oids = true",
      `${source}CREATE TABLE t WITH (oids = true) AS SELECT a FROM s`,
    ],
  ];
  for (const [name, sql] of refusals) {
    native(`table properties: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        const refusal = (await client.query(sql).then(
          () => assert.fail(`${sql} was accepted`),
          (error: unknown) => error,
        )) as { code: string; message: string };
        assert.ok(["22023", "0A000", "42601"].includes(refusal.code), refusal.code);
        const error = (await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => [item.code, item.message]),
          [["IncompatibleChange", `CREATE TABLE public.t: ${refusal.message}`]],
        );
      }),
    );
  }

  native("table properties: a permanent table may not reference an unlogged one", () =>
    server.withDatabase(async (client) => {
      const setup =
        "CREATE UNLOGGED TABLE u (a integer PRIMARY KEY); CREATE TABLE p (a integer PRIMARY KEY);";
      await client.query(setup);
      const refused = [
        "CREATE TABLE t (a integer REFERENCES u)",
        "CREATE TABLE t (a integer, FOREIGN KEY (a) REFERENCES u)",
        "CREATE TABLE t (a integer); ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES u",
      ];
      for (const sql of refused) {
        const refusal = (await server.withDatabase(async (other) => {
          await other.query(setup);
          return other.query(sql).then(
            () => assert.fail(`${sql} was accepted`),
            (error: unknown) => error,
          );
        })) as { code: string; message: string };
        assert.equal(refusal.code, "42P16");
        const error = (await Effect.runPromise(
          Effect.flip(replay(`${setup}\n${sql}`)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => [item.code, item.message]),
          [
            [
              "IncompatibleChange",
              `Table public.t references unlogged table public.u: ${refusal.message}`,
            ],
          ],
        );
      }
      // The other directions PostgreSQL accepts, and so does the replay.
      const accepted = [
        "CREATE UNLOGGED TABLE t (a integer REFERENCES p)",
        "CREATE UNLOGGED TABLE t (a integer REFERENCES u)",
        "CREATE TABLE t (a integer REFERENCES p)",
      ];
      for (const sql of accepted) {
        await server.withDatabase(async (other) => {
          await other.query(setup);
          await other.query(sql);
        });
        await Effect.runPromise(replay(`${setup}\n${sql}`));
      }
    }),
  );

  native(
    "table properties: a missing tablespace is refused unless declared; access methods are checked (ADR 0073 Decision 6.3, ADR 0074 Decision 8.3)",
    () =>
      server.withDatabase(async (client) => {
        const sql = "CREATE TABLE t (a integer) TABLESPACE nope";
        await assert.rejects(client.query(sql), { code: "42704" });
        await assert.rejects(
          Effect.runPromise(
            Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast)),
          ),
        );
        const model = await Effect.runPromise(replay(sql));
        assert.equal(Object.keys(model.tables[0]!.options ?? {}).length, 1);
        const unknown = "CREATE TABLE t (a integer) USING nope";
        await assert.rejects(client.query(unknown), { code: "42704" });
        await assert.rejects(Effect.runPromise(replay(unknown)));
      }),
  );

  native("table properties: a tablespace is a property of the table", () =>
    server.withDatabase(async (client) => {
      const directory = await mkdtemp(join(tmpdir(), "uncutsql-tablespace-"));
      const space = `uncutsql_ts_${process.pid}`;
      try {
        await client.query(`CREATE TABLESPACE ${space} LOCATION '${directory}'`);
        const sql = `CREATE TABLE t (a integer) TABLESPACE ${space}`;
        await client.query(sql);
        const direct = await catalogSnapshot(client);
        assert.equal((direct.tables[0] as { tablespace: string }).tablespace, space);
        await client.query("DROP TABLE t");
        const written = await throughModel(sql);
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
