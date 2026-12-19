// `ALTER INDEX` (ADR 0056 Decisions 2, 3 and 3.4, PGT-06-3): the replay, written back by
// `fromDatabaseSchema`, gives PostgreSQL's catalog, the refusals carry PostgreSQL's messages,
// `DROP EXTENSION` drops the indexes that depend on it, and the locks are those the costs report.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { catalogSnapshot } from "./catalog.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const role = "uncutsql_pgt063_owner";
const createRole = `DO $$ BEGIN CREATE ROLE ${role}; EXCEPTION WHEN duplicate_object THEN NULL; END $$;`;

const setup = `CREATE EXTENSION pg_trgm;
CREATE TABLE t (a integer, b text, c integer, CONSTRAINT k UNIQUE (a) INCLUDE (c), CONSTRAINT pk PRIMARY KEY (c));
CREATE INDEX i ON t (a, lower(b), (a + c));
CREATE INDEX j ON t (b) INCLUDE (c);
CREATE VIEW v AS SELECT a FROM t;\n`;

interface IndexRow {
  readonly dependsOn: readonly string[] | null;
  readonly name: string;
  readonly parameters: readonly string[] | null;
  readonly statistics: readonly { column: number; target: number }[] | null;
  readonly tablespace: string | null;
}

/** Changes that run, with the rows (name and changed properties) of the indexes of `t` afterwards. */
const forms: readonly (readonly [
  sql: string,
  rows: Readonly<Record<string, Partial<IndexRow>>>,
])[] = [
  ["ALTER INDEX i RENAME TO i2", { i2: {} }],
  ["ALTER INDEX IF EXISTS i RENAME TO i2", { i2: {} }],
  ["ALTER INDEX IF EXISTS nope RENAME TO x", { i: {} }],
  ["ALTER INDEX public.k RENAME TO k2", { k2: {} }],
  ["ALTER INDEX pk RENAME TO pk2", { pk2: {} }],
  ["ALTER TABLE t CLUSTER ON i; ALTER INDEX i RENAME TO i2", { i2: {} }],
  [
    "ALTER INDEX i SET (deduplicate_items = off, fillfactor = 70)",
    { i: { parameters: ["deduplicate_items=off", "fillfactor=70"] } },
  ],
  [
    "ALTER INDEX i SET (fillfactor = 70); ALTER INDEX i SET (fillfactor = 80)",
    { i: { parameters: ["fillfactor=80"] } },
  ],
  ["ALTER INDEX i SET (fillfactor = 70); ALTER INDEX i RESET (fillfactor)", { i: {} }],
  ["ALTER INDEX IF EXISTS i RESET (fillfactor, deduplicate_items)", { i: {} }],
  [
    "ALTER INDEX i SET (toast.fillfactor = 70, toast.nope = 1); ALTER INDEX i RESET (foo.bar)",
    { i: {} },
  ],
  ["ALTER INDEX k SET (fillfactor = 60)", { k: { parameters: ["fillfactor=60"] } }],
  ["ALTER INDEX j SET (fillfactor = 40), RESET (fillfactor)", { j: {} }],
  ["ALTER INDEX i SET TABLESPACE pg_default", { i: {} }],
  ["ALTER INDEX IF EXISTS nope SET TABLESPACE pg_default", { i: {} }],
  [
    "ALTER INDEX i ALTER COLUMN 2 SET STATISTICS 100",
    { i: { statistics: [{ column: 2, target: 100 }] } },
  ],
  [
    "ALTER INDEX i ALTER 3 SET STATISTICS 10001, ALTER COLUMN 2 SET STATISTICS 0",
    {
      i: {
        statistics: [
          { column: 2, target: 0 },
          { column: 3, target: 10000 },
        ],
      },
    },
  ],
  ["ALTER INDEX i ALTER 2 SET STATISTICS 100; ALTER INDEX i ALTER 2 SET STATISTICS -1", { i: {} }],
  [
    "ALTER INDEX i ALTER 2 SET STATISTICS 100; ALTER INDEX i ALTER 2 SET STATISTICS DEFAULT",
    { i: {} },
  ],
  ["ALTER INDEX IF EXISTS nope ALTER 2 SET STATISTICS 5", { i: {} }],
  ["ALTER INDEX i DEPENDS ON EXTENSION pg_trgm", { i: { dependsOn: ["pg_trgm"] } }],
  [
    "ALTER INDEX i DEPENDS ON EXTENSION pg_trgm; ALTER INDEX i DEPENDS ON EXTENSION plpgsql",
    { i: { dependsOn: ["pg_trgm", "plpgsql"] } },
  ],
  [
    "ALTER INDEX i DEPENDS ON EXTENSION pg_trgm; ALTER INDEX i NO DEPENDS ON EXTENSION pg_trgm",
    { i: {} },
  ],
  ["ALTER INDEX i NO DEPENDS ON EXTENSION pg_trgm", { i: {} }],
  ["ALTER INDEX k DEPENDS ON EXTENSION pg_trgm", { k: { dependsOn: ["pg_trgm"] } }],
  ["ALTER INDEX pk DEPENDS ON EXTENSION plpgsql", { pk: { dependsOn: ["plpgsql"] } }],
  [
    "ALTER INDEX i SET (fillfactor = 70), ALTER 2 SET STATISTICS 9, SET TABLESPACE pg_default",
    { i: { parameters: ["fillfactor=70"], statistics: [{ column: 2, target: 9 }] } },
  ],
  // The index of `b` is rebuilt: its statistics and extension dependency are gone, its parameters stay.
  [
    "ALTER INDEX i ALTER 2 SET STATISTICS 9, SET (fillfactor = 70); ALTER INDEX i DEPENDS ON EXTENSION pg_trgm; ALTER TABLE t ALTER COLUMN b TYPE varchar",
    { i: { parameters: ["fillfactor=70"] } },
  ],
  [
    "ALTER INDEX i ALTER 2 SET STATISTICS 9; ALTER INDEX i DEPENDS ON EXTENSION pg_trgm; ALTER TABLE t ALTER COLUMN b TYPE varchar",
    { i: {} },
  ],
  [
    "ALTER INDEX i ALTER 2 SET STATISTICS 9; ALTER INDEX i DEPENDS ON EXTENSION pg_trgm; ALTER TABLE t ADD COLUMN z integer; ALTER TABLE t ALTER COLUMN z TYPE bigint",
    { i: { dependsOn: ["pg_trgm"], statistics: [{ column: 2, target: 9 }] } },
  ],
  [
    "ALTER INDEX k DEPENDS ON EXTENSION pg_trgm; ALTER TABLE t ALTER COLUMN c TYPE bigint",
    { k: {} },
  ],
  // The index depends on the extension and goes with it.
  ["ALTER INDEX j DEPENDS ON EXTENSION pg_trgm; DROP EXTENSION pg_trgm", {}],
  [
    "ALTER INDEX i DEPENDS ON EXTENSION pg_trgm; ALTER INDEX j DEPENDS ON EXTENSION pg_trgm; DROP EXTENSION pg_trgm",
    {},
  ],
];

/** Changes PostgreSQL refuses, with the SQLSTATE they have and the code replay reports. */
const refusals: readonly (readonly [sql: string, state: string, code: string])[] = [
  ["ALTER INDEX nope SET TABLESPACE pg_default", "42P01", "UndeclaredIndex"],
  ["ALTER INDEX nope SET (fillfactor = 70)", "42P01", "UndeclaredIndex"],
  ["ALTER INDEX nope RENAME TO x", "42P01", "UndeclaredIndex"],
  ["ALTER INDEX nope DEPENDS ON EXTENSION pg_trgm", "42P01", "UndeclaredIndex"],
  ["ALTER INDEX nope ALTER 1 SET STATISTICS 5", "42P01", "UndeclaredIndex"],
  ["ALTER INDEX s.i SET TABLESPACE pg_default", "3F000", "UndeclaredIndex"],
  ["ALTER INDEX t SET TABLESPACE pg_default", "42809", "WrongObjectKind"],
  ["ALTER INDEX IF EXISTS t SET (fillfactor = 70)", "42809", "WrongObjectKind"],
  ["ALTER INDEX v SET TABLESPACE pg_default", "42809", "WrongObjectKind"],
  ["ALTER INDEX t DEPENDS ON EXTENSION pg_trgm", "42809", "WrongObjectKind"],
  ["ALTER INDEX i ALTER 1 SET STATISTICS 5", "0A000", "IncompatibleChange"],
  ["ALTER INDEX i ALTER COLUMN 9 SET STATISTICS 5", "42703", "IncompatibleChange"],
  ["ALTER INDEX j ALTER 2 SET STATISTICS 5", "0A000", "IncompatibleChange"],
  ["ALTER INDEX j ALTER 3 SET STATISTICS 5", "42703", "IncompatibleChange"],
  ["ALTER INDEX k ALTER 1 SET STATISTICS 5", "0A000", "IncompatibleChange"],
  ["ALTER INDEX k ALTER 2 SET STATISTICS 5", "0A000", "IncompatibleChange"],
  ["ALTER INDEX i ALTER 2 SET STATISTICS -2", "22023", "IncompatibleChange"],
  ["ALTER INDEX i ALTER 0 SET STATISTICS 5", "22023", "IncompatibleChange"],
  ["ALTER INDEX IF EXISTS nope ALTER 0 SET STATISTICS 5", "22023", "IncompatibleChange"],
  ["ALTER INDEX i ALTER 32768 SET STATISTICS 5", "22023", "IncompatibleChange"],
  ["ALTER INDEX i SET (nope = 1)", "22023", "IncompatibleChange"],
  ["ALTER INDEX i SET (fillfactor = 5)", "22023", "IncompatibleChange"],
  ["ALTER INDEX i SET (foo.fillfactor = 70)", "22023", "IncompatibleChange"],
  ["ALTER INDEX i RESET (fillfactor = 70)", "42601", "IncompatibleChange"],
  [
    "ALTER INDEX i SET TABLESPACE pg_default, SET TABLESPACE pg_default",
    "42601",
    "IncompatibleChange",
  ],
  ["ALTER INDEX i DEPENDS ON EXTENSION nope", "42704", "UndeclaredExtension"],
  ["ALTER INDEX i NO DEPENDS ON EXTENSION nope", "42704", "UndeclaredExtension"],
  ["ALTER INDEX i RENAME TO j", "42P07", "RelationNameCollision"],
  ["ALTER INDEX i RENAME TO t", "42P07", "RelationNameCollision"],
  ["ALTER INDEX i RENAME TO k", "42P07", "RelationNameCollision"],
  ["ALTER INDEX k RENAME TO i", "42P07", "RelationNameCollision"],
  ["ALTER INDEX i RENAME TO i", "42P07", "RelationNameCollision"],
  // An action that applies before the refused one leaves nothing behind.
  ["ALTER INDEX i SET (fillfactor = 70), ALTER 1 SET STATISTICS 5", "0A000", "IncompatibleChange"],
];

/** The message of a refusal: the diagnostic's text after the statement it names. */
export const messageOf = (error: SchemaDiffError): readonly string[] =>
  error.diagnostics.map((item) => item.message.slice(item.message.indexOf(": ") + 2));

export const rejected = async (client: { query: (sql: string) => Promise<unknown> }, sql: string) =>
  (await client.query(sql).then(
    () => assert.fail(`${sql} was accepted`),
    (error: unknown) => error,
  )) as { code: string; message: string };

const indexRows = (snapshot: Awaited<ReturnType<typeof catalogSnapshot>>) =>
  (snapshot.indexes as readonly (IndexRow & { table: string })[]).filter(
    (item) => item.table === "t",
  );

export const alterIndexTests = (native: Native, server: NativeServer): void => {
  for (const [sql, expected] of forms) {
    native(`${sql}: the catalog is the model's, replayed and written back`, () =>
      server.withDatabase(async (client) => {
        await client.query(setup + sql);
        const direct = await catalogSnapshot(client);
        const rows = indexRows(direct);
        for (const [name, changes] of Object.entries(expected)) {
          const row = rows.find((item) => item.name === name);
          assert.ok(row !== undefined, `${sql}: index ${name} is missing`);
          assert.deepEqual(
            {
              dependsOn: row.dependsOn,
              parameters: row.parameters,
              statistics: row.statistics,
              tablespace: row.tablespace,
            },
            { dependsOn: null, parameters: null, statistics: null, tablespace: null, ...changes },
            sql,
          );
        }
        // No other index is there but the ones the statement leaves: three of `setup` or fewer.
        assert.ok(rows.length <= 4, sql);
        const written = await throughModel(`${setup}${sql};`);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await catalogSnapshot(other), direct, written);
        });
      }),
    );
  }

  for (const [sql, state, code] of refusals) {
    native(`${sql}: refused with PostgreSQL's message`, () =>
      server.withDatabase(async (client) => {
        await client.query(setup);
        const before = await catalogSnapshot(client);
        const refusal = await rejected(client, sql);
        assert.equal(refusal.code, state, sql);
        const error = (await Effect.runPromise(
          Effect.flip(replay(`${setup}${sql}`)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => item.code),
          [code],
          sql,
        );
        // A missing schema is PostgreSQL's 3F000; replay reports the index that no statement declares.
        if (state !== "3F000") {
          assert.deepEqual(messageOf(error), [refusal.message], sql);
        }
        assert.deepEqual(await catalogSnapshot(client), before, "nothing changed");
      }),
    );
  }

  native(
    "DROP EXTENSION is refused while a key's index depends on it, and CASCADE drops the key",
    () =>
      server.withDatabase(async (client) => {
        const sql = `${setup}ALTER INDEX k DEPENDS ON EXTENSION pg_trgm;\n`;
        await client.query(sql);
        assert.equal((await rejected(client, "DROP EXTENSION pg_trgm")).code, "2BP01");
        const error = (await Effect.runPromise(
          Effect.flip(replay(`${sql}DROP EXTENSION pg_trgm`)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => item.code),
          ["DependentObject"],
        );
        await client.query("DROP EXTENSION pg_trgm CASCADE");
        const names = (await catalogSnapshot(client)).constraints.map(
          (item) => (item as { name: string }).name,
        );
        assert.ok(!names.includes("k"), names.join(", "));
      }),
  );

  native("the locks of the actions are those the costs report", () =>
    server.withDatabase(async (client) => {
      await client.query(setup);
      for (const sql of [
        "ALTER INDEX i RENAME TO i2",
        "ALTER INDEX k RENAME TO k2",
        "ALTER INDEX i SET (fillfactor = 70)",
        "ALTER INDEX i RESET (fillfactor)",
        "ALTER INDEX i ALTER 2 SET STATISTICS 5",
        "ALTER INDEX i SET TABLESPACE pg_default",
        "ALTER INDEX i DEPENDS ON EXTENSION pg_trgm",
        "ALTER INDEX i NO DEPENDS ON EXTENSION pg_trgm",
        "ALTER INDEX k DEPENDS ON EXTENSION pg_trgm",
      ] as const) {
        const [, name = "i"] = /^ALTER INDEX (\w+)/.exec(sql) ?? [];
        const renamed = sql.includes("RENAME TO") ? sql.replace(/.* TO /, "") : name;
        await client.query("BEGIN");
        await client.query(sql);
        const held = (
          await values(
            client,
            `SELECT relation::regclass::text, mode FROM pg_locks WHERE mode <> 'AccessShareLock' AND relation IN ('t'::regclass, '${renamed}'::regclass)`,
          )
        ).map((row) => `${String(row[0])} ${String(row[1])}`);
        await client.query("ROLLBACK");
        const flows = await Effect.runPromise(
          Effect.flatMap(dialect.parse(`${setup}${sql}`), (ast) => dialect.toDataFlow!(ast)),
        );
        const exclusive = (flows[flows.length - 1]?.costs ?? []).flatMap((item) =>
          item._tag === "Lock" && item.mode === "ACCESS EXCLUSIVE" ? [item.table!.name] : [],
        );
        // The table is never locked; the index is, in the mode the cost item names.
        assert.ok(!held.some((item) => item.startsWith("t ")), `${sql}: ${held.join(", ")}`);
        assert.equal(
          held.includes(`${renamed} AccessExclusiveLock`),
          exclusive.includes(name),
          `${sql}: ${held.join(", ")}`,
        );
      }
    }),
  );

  native("ALL IN TABLESPACE moves the plain and key indexes of the tablespace, with OWNED BY", () =>
    server.withDatabase(async (client) => {
      const directory = await mkdtemp(join(tmpdir(), "uncutsql-index-tablespace-"));
      const space = `uncutsql_ts63_${process.pid}`;
      const names = ["a", "b"];
      const row = async (other: Parameters<typeof catalogSnapshot>[0]) =>
        Object.fromEntries(
          (await catalogSnapshot(other)).indexes.map((item) => {
            const found = item as { name: string; tablespace: string | null };
            return [found.name, found.tablespace];
          }),
        );
      try {
        await client.query(createRole);
        await client.query(`CREATE TABLESPACE ${space} LOCATION '${directory}'`);
        const tables = `CREATE TABLE a (x integer, CONSTRAINT ak UNIQUE (x) USING INDEX TABLESPACE ${space});
CREATE INDEX ai ON a (x) TABLESPACE ${space};
CREATE INDEX aj ON a (x);
CREATE TABLE b (x integer, CONSTRAINT bk UNIQUE (x) USING INDEX TABLESPACE ${space});
ALTER TABLE b OWNER TO ${role};
CREATE INDEX bi ON b (x) TABLESPACE ${space};
CREATE INDEX bj ON b (x);\n`;
        const moves = [
          `ALTER INDEX ALL IN TABLESPACE pg_default SET TABLESPACE ${space}`,
          `ALTER INDEX ALL IN TABLESPACE ${space} SET TABLESPACE pg_default NOWAIT`,
          `ALTER INDEX ALL IN TABLESPACE ${space} OWNED BY ${role} SET TABLESPACE pg_default`,
          `ALTER INDEX ALL IN TABLESPACE ${space} OWNED BY CURRENT_USER SET TABLESPACE pg_default`,
          `ALTER INDEX ALL IN TABLESPACE pg_default OWNED BY SESSION_USER, ${role} SET TABLESPACE ${space}`,
          `ALTER INDEX ALL IN TABLESPACE ${space} SET TABLESPACE ${space}`,
        ];
        for (const move of moves) {
          for (const table of names) {
            await client.query(`DROP TABLE IF EXISTS ${table}`);
          }
          await client.query(tables + move);
          const direct = await row(client);
          const written = await throughModel(`${tables}${move};`);
          for (const table of names) {
            await client.query(`DROP TABLE IF EXISTS ${table}`);
          }
          await client.query(written);
          assert.deepEqual(await row(client), direct, move);
        }
      } finally {
        for (const table of names) {
          await client.query(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
        }
        await client.query(`DROP TABLESPACE IF EXISTS ${space}`).catch(() => undefined);
        await rm(directory, { force: true, recursive: true });
      }
    }),
  );
};
