// `OWNER TO`, `CLUSTER ON`, `SET WITHOUT CLUSTER`, `REPLICA IDENTITY` and `ALTER TABLE ALL IN
// TABLESPACE` (ADR 0056 Decisions 2.8 and 3.1, PGT-03-5): the replay, written back by
// `fromDatabaseSchema`, gives PostgreSQL's catalog, and the refusals carry PostgreSQL's messages.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { withRoles } from "../declared-roles.ts";
import { catalogSnapshot } from "./catalog.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const role = "uncutsql_pgt035_owner";
const createRole = `DO $$ BEGIN CREATE ROLE ${role}; EXCEPTION WHEN duplicate_object THEN NULL; END $$;`;

const base = `CREATE TABLE t (a integer NOT NULL, b text, c integer NOT NULL, d integer PRIMARY KEY);
CREATE UNIQUE INDEX i ON t (a);
CREATE UNIQUE INDEX j ON t (a, c);\n`;

const rowOf = (expected: object) => ({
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

const tableRow = async (client: Parameters<typeof catalogSnapshot>[0]) =>
  (await catalogSnapshot(client)).tables.find((item) => (item as { name: string }).name === "t");

/** Changes that run, with the `tables` row of `t` PostgreSQL's catalog shows afterwards. */
const changes: readonly (readonly [sql: string, row: object])[] = [
  ["ALTER TABLE t OWNER TO CURRENT_USER", {}],
  ["ALTER TABLE t OWNER TO CURRENT_ROLE", {}],
  ["ALTER TABLE t OWNER TO SESSION_USER", {}],
  [`ALTER TABLE t OWNER TO ${role}`, { owner: role }],
  [`ALTER TABLE t OWNER TO ${role}, OWNER TO CURRENT_USER`, {}],
  ["ALTER TABLE t CLUSTER ON i", { clusterOn: "i" }],
  ["ALTER TABLE t CLUSTER ON t_pkey", { clusterOn: "t_pkey" }],
  ["ALTER TABLE t CLUSTER ON i, CLUSTER ON j", { clusterOn: "j" }],
  ["ALTER TABLE t CLUSTER ON i, SET WITHOUT CLUSTER", {}],
  ["ALTER TABLE t SET WITHOUT CLUSTER", {}],
  ["ALTER TABLE t REPLICA IDENTITY FULL", { replicaIdentity: "full" }],
  ["ALTER TABLE t REPLICA IDENTITY NOTHING", { replicaIdentity: "nothing" }],
  ["ALTER TABLE t REPLICA IDENTITY FULL, REPLICA IDENTITY DEFAULT", {}],
  ["ALTER TABLE t REPLICA IDENTITY USING INDEX i", { replicaIdentity: "index i" }],
  ["ALTER TABLE t REPLICA IDENTITY USING INDEX t_pkey", { replicaIdentity: "index t_pkey" }],
  ["ALTER TABLE t REPLICA IDENTITY USING INDEX i, REPLICA IDENTITY DEFAULT", {}],
  [
    `ALTER TABLE t OWNER TO ${role}, ADD COLUMN e integer, CLUSTER ON j, REPLICA IDENTITY USING INDEX j`,
    { clusterOn: "j", owner: role, replicaIdentity: "index j" },
  ],
  // The index goes: the clustering is gone and the replica identity behaves as nothing.
  [
    "ALTER TABLE t CLUSTER ON i, REPLICA IDENTITY USING INDEX i; DROP INDEX i",
    { replicaIdentity: "nothing" },
  ],
  [
    "ALTER TABLE t CLUSTER ON i, REPLICA IDENTITY USING INDEX i; ALTER TABLE t DROP COLUMN a CASCADE",
    { replicaIdentity: "nothing" },
  ],
  [
    "ALTER TABLE t CLUSTER ON t_pkey, REPLICA IDENTITY USING INDEX t_pkey; ALTER TABLE t DROP CONSTRAINT t_pkey",
    { replicaIdentity: "nothing" },
  ],
  [
    "ALTER TABLE t CLUSTER ON t_pkey, REPLICA IDENTITY USING INDEX t_pkey; ALTER TABLE t DROP COLUMN d",
    { replicaIdentity: "nothing" },
  ],
  [
    "ALTER TABLE t CLUSTER ON i, REPLICA IDENTITY USING INDEX j; DROP INDEX i",
    { replicaIdentity: "index j" },
  ],
  // The index is renamed with its constraint, or rebuilt by a type change.
  [
    "ALTER TABLE t CLUSTER ON t_pkey, REPLICA IDENTITY USING INDEX t_pkey; ALTER TABLE t RENAME CONSTRAINT t_pkey TO k",
    { clusterOn: "k", replicaIdentity: "index k" },
  ],
  [
    "ALTER TABLE t CLUSTER ON t_pkey, REPLICA IDENTITY USING INDEX t_pkey; ALTER TABLE t ALTER COLUMN d TYPE bigint",
    { clusterOn: "t_pkey", replicaIdentity: "index t_pkey" },
  ],
  [
    "ALTER TABLE t CLUSTER ON i, REPLICA IDENTITY USING INDEX i; ALTER TABLE t ALTER COLUMN a TYPE bigint",
    { clusterOn: "i", replicaIdentity: "index i" },
  ],
  [
    "ALTER TABLE t CLUSTER ON i, REPLICA IDENTITY USING INDEX i; ALTER TABLE t RENAME COLUMN a TO z",
    { clusterOn: "i", replicaIdentity: "index i" },
  ],
  [
    "ALTER TABLE t CLUSTER ON i, REPLICA IDENTITY USING INDEX i; ALTER TABLE t RENAME TO u; ALTER TABLE u RENAME TO t",
    { clusterOn: "i", replicaIdentity: "index i" },
  ],
];

/** Changes PostgreSQL refuses, in a table with the indexes of `base` and those of `refusalSetup`. */
const refusalSetup = `CREATE TABLE u (a integer NOT NULL);
CREATE UNIQUE INDEX other ON u (a);
CREATE INDEX plain ON t (a);
CREATE UNIQUE INDEX partial ON t (a) WHERE a > 0;
CREATE UNIQUE INDEX expr ON t ((a + 1));
CREATE UNIQUE INDEX nullable ON t (b);
CREATE INDEX hashed ON t USING hash (a);
CREATE INDEX hashed_partial ON t USING hash (a) WHERE a > 0;
CREATE VIEW v AS SELECT a FROM t;
CREATE TABLE d (a integer NOT NULL, UNIQUE (a) DEFERRABLE);\n`;

const refusals: readonly string[] = [
  "ALTER TABLE t CLUSTER ON nope",
  "ALTER TABLE t CLUSTER ON other",
  "ALTER TABLE t CLUSTER ON u",
  "ALTER TABLE t CLUSTER ON v",
  "ALTER TABLE t CLUSTER ON partial",
  "ALTER TABLE t CLUSTER ON hashed",
  "ALTER TABLE t CLUSTER ON hashed_partial",
  "ALTER TABLE t REPLICA IDENTITY USING INDEX nope",
  "ALTER TABLE t REPLICA IDENTITY USING INDEX other",
  "ALTER TABLE t REPLICA IDENTITY USING INDEX u",
  "ALTER TABLE t REPLICA IDENTITY USING INDEX v",
  "ALTER TABLE t REPLICA IDENTITY USING INDEX plain",
  "ALTER TABLE t REPLICA IDENTITY USING INDEX partial",
  "ALTER TABLE t REPLICA IDENTITY USING INDEX expr",
  "ALTER TABLE t REPLICA IDENTITY USING INDEX nullable",
  "ALTER TABLE t REPLICA IDENTITY USING INDEX hashed",
  "ALTER TABLE d REPLICA IDENTITY USING INDEX d_a_key",
  "ALTER TABLE t OWNER TO CURRENT_USER, REPLICA IDENTITY USING INDEX nullable",
];

export const alterTableIndexPropertiesTests = (native: Native, server: NativeServer): void => {
  for (const [sql, expected] of changes) {
    native(`${sql}: the catalog is the model's, replayed and written back`, () =>
      server.withDatabase(async (client) => {
        await client.query(createRole);
        await client.query(`${base}${sql}`);
        const direct = await catalogSnapshot(client);
        assert.deepEqual(
          direct.tables.find((item) => (item as { name: string }).name === "t"),
          rowOf(expected),
        );
        const written = await throughModel(`${base}${sql};`);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await catalogSnapshot(other), direct, written);
        });
      }),
    );
  }

  for (const sql of refusals) {
    native(`${sql}: refused with PostgreSQL's message`, () =>
      server.withDatabase(async (client) => {
        await client.query(`${base}${refusalSetup}`);
        const refusal = (await client.query(sql).then(
          () => assert.fail(`${sql} was accepted`),
          (error: unknown) => error,
        )) as { code: string; message: string };
        const error = (await Effect.runPromise(
          Effect.flip(replay(`${base}${refusalSetup}${sql}`)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => item.message.slice(item.message.indexOf(": ") + 2)),
          [refusal.message],
          sql,
        );
        // The table is unchanged.
        assert.deepEqual(await tableRow(client), rowOf({}));
      }),
    );
  }

  // The drop runs first, in the pass before the miscellaneous one, whatever the written order.
  for (const sql of [
    "ALTER TABLE t CLUSTER ON i, DROP COLUMN a",
    "ALTER TABLE t DROP COLUMN a, REPLICA IDENTITY USING INDEX i",
  ]) {
    native(`${sql}: the index is gone when the action runs`, () =>
      server.withDatabase(async (client) => {
        await client.query(base);
        const refusal = (await client.query(sql).then(
          () => assert.fail(`${sql} was accepted`),
          (error: unknown) => error,
        )) as { message: string };
        const error = (await Effect.runPromise(
          Effect.flip(replay(`${base}${sql}`)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => item.message.slice(item.message.indexOf(": ") + 2)),
          [refusal.message],
          sql,
        );
      }),
    );
  }

  native("the locks of the actions are those the costs report", () =>
    server.withDatabase(async (client) => {
      await client.query(`${base}${createRole}`);
      for (const [sql, mode] of [
        ["ALTER TABLE t CLUSTER ON i", "ShareUpdateExclusiveLock"],
        ["ALTER TABLE t SET WITHOUT CLUSTER", "ShareUpdateExclusiveLock"],
        ["ALTER TABLE t OWNER TO CURRENT_USER", "AccessExclusiveLock"],
        [`ALTER TABLE t OWNER TO ${role}`, "AccessExclusiveLock"],
        ["ALTER TABLE t REPLICA IDENTITY FULL", "AccessExclusiveLock"],
        ["ALTER TABLE t REPLICA IDENTITY USING INDEX i", "AccessExclusiveLock"],
      ] as const) {
        await client.query("BEGIN");
        await client.query(sql);
        const held = (
          await values(
            client,
            "SELECT mode FROM pg_locks WHERE relation = 't'::regclass AND mode <> 'AccessShareLock'",
          )
        ).map((row) => String(row[0]));
        await client.query("ROLLBACK");
        const flows = await Effect.runPromise(
          Effect.flatMap(dialect.parse(withRoles(`${base}${sql}`)), (ast) =>
            dialect.toDataFlow!(ast),
          ),
        );
        const exclusive = (flows[flows.length - 1]?.costs ?? []).some(
          (item) => item._tag === "Lock" && item.mode === "ACCESS EXCLUSIVE",
        );
        assert.ok(held.includes(mode), `${sql}: ${held.join(", ")}`);
        assert.equal(held.includes("AccessExclusiveLock"), exclusive, sql);
      }
    }),
  );

  native("DROP NOT NULL of a column of the replica identity index is refused", () =>
    server.withDatabase(async (client) => {
      const setup = `${base}ALTER TABLE t REPLICA IDENTITY USING INDEX j;\n`;
      await client.query(setup);
      const sql = "ALTER TABLE t ALTER COLUMN c DROP NOT NULL";
      const refusal = (await client.query(sql).then(
        () => assert.fail(`${sql} was accepted`),
        (error: unknown) => error,
      )) as { code: string; message: string };
      const error = (await Effect.runPromise(
        Effect.flip(replay(`${setup}${sql}`)),
      )) as SchemaDiffError;
      assert.deepEqual(
        error.diagnostics.map((item) => item.message.slice(item.message.indexOf(": ") + 2)),
        [refusal.message],
      );
      assert.equal(refusal.code, "42P16");
      // A column outside the index is free.
      await client.query("ALTER TABLE t ALTER COLUMN b DROP NOT NULL");
      await Effect.runPromise(replay(`${setup}ALTER TABLE t ALTER COLUMN b DROP NOT NULL`));
    }),
  );

  native("ALL IN TABLESPACE moves the tables of the tablespace, with the OWNED BY filter", () =>
    server.withDatabase(async (client) => {
      const directory = await mkdtemp(join(tmpdir(), "uncutsql-tablespace-"));
      const space = `uncutsql_ts5_${process.pid}`;
      const names = ["a", "b", "c", "d"];
      const row = async (other: Parameters<typeof catalogSnapshot>[0]) =>
        Object.fromEntries(
          (await catalogSnapshot(other)).tables.map((item) => {
            const found = item as { name: string; owner: string | null; tablespace: string | null };
            return [found.name, [found.owner, found.tablespace]];
          }),
        );
      try {
        await client.query(createRole);
        await client.query(`CREATE TABLESPACE ${space} LOCATION '${directory}'`);
        const setup = `CREATE TABLE a (x integer);
CREATE TABLE b (x integer);
ALTER TABLE b OWNER TO ${role};
CREATE TABLE c (x integer) TABLESPACE ${space};
CREATE TABLE d (x integer) TABLESPACE ${space};
ALTER TABLE d OWNER TO ${role};\n`;
        const moves = [
          `ALTER TABLE ALL IN TABLESPACE pg_default SET TABLESPACE ${space}`,
          `ALTER TABLE ALL IN TABLESPACE pg_default OWNED BY CURRENT_USER SET TABLESPACE ${space} NOWAIT`,
          `ALTER TABLE ALL IN TABLESPACE pg_default OWNED BY ${role} SET TABLESPACE ${space}`,
          `ALTER TABLE ALL IN TABLESPACE pg_default OWNED BY SESSION_USER, ${role} SET TABLESPACE ${space}`,
          `ALTER TABLE ALL IN TABLESPACE ${space} SET TABLESPACE pg_default`,
          `ALTER TABLE ALL IN TABLESPACE ${space} OWNED BY CURRENT_ROLE SET TABLESPACE pg_default`,
          `ALTER TABLE ALL IN TABLESPACE ${space} OWNED BY ${role} SET TABLESPACE ${space}`,
        ];
        for (const move of moves) {
          for (const table of names) {
            await client.query(`DROP TABLE IF EXISTS ${table}`);
          }
          await client.query(setup + move);
          const direct = await row(client);
          const written = await throughModel(`${setup}${move};`);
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
