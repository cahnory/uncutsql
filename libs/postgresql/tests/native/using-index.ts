// ADD UNIQUE | PRIMARY KEY USING INDEX (ADR 0056 Decision 10.3, PGT-05): the replay, written back by
// `fromDatabaseSchema`, gives the catalog of the SQL (the constraint, the index name, the NOT NULL
// state, the index properties it keeps), and each refusal carries PostgreSQL's message. Registered
// by `native.test.ts`.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const setup = "CREATE TABLE t (a integer, b integer, c text);\n";

/** Each form: the index and what adopts it. */
const forms: readonly (readonly [name: string, sql: string])[] = [
  [
    "UNIQUE keeps the name of the index",
    "CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t ADD UNIQUE USING INDEX i",
  ],
  [
    "a constraint name renames the index",
    "CREATE UNIQUE INDEX i ON t (a, b); ALTER TABLE t ADD CONSTRAINT k UNIQUE USING INDEX i",
  ],
  [
    "the constraint name of the index",
    "CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t ADD CONSTRAINT i UNIQUE USING INDEX i",
  ],
  [
    "PRIMARY KEY makes the column NOT NULL",
    "CREATE UNIQUE INDEX i ON t (a, b); ALTER TABLE t ADD CONSTRAINT p PRIMARY KEY USING INDEX i",
  ],
  [
    "PRIMARY KEY keeps the name of a NOT NULL constraint",
    "ALTER TABLE t ADD CONSTRAINT nn NOT NULL a; CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t ADD PRIMARY KEY USING INDEX i",
  ],
  [
    "PRIMARY KEY over a column that is NOT NULL already",
    "ALTER TABLE t ALTER COLUMN a SET NOT NULL; CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t ADD PRIMARY KEY USING INDEX i",
  ],
  [
    "INCLUDE, WITH and NULLS NOT DISTINCT become the constraint's",
    "CREATE UNIQUE INDEX i ON t (a) INCLUDE (b, c) NULLS NOT DISTINCT WITH (deduplicate_items = off, fillfactor = 70); ALTER TABLE t ADD CONSTRAINT k UNIQUE USING INDEX i",
  ],
  [
    "INCLUDE of a primary key",
    "CREATE UNIQUE INDEX i ON t (a) INCLUDE (b); ALTER TABLE t ADD PRIMARY KEY USING INDEX i",
  ],
  [
    "DEFERRABLE",
    "CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t ADD CONSTRAINT k UNIQUE USING INDEX i DEFERRABLE",
  ],
  [
    "INITIALLY DEFERRED implies DEFERRABLE",
    "CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t ADD PRIMARY KEY USING INDEX i INITIALLY DEFERRED",
  ],
  [
    "DEFERRABLE INITIALLY IMMEDIATE",
    "CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t ADD UNIQUE USING INDEX i DEFERRABLE INITIALLY IMMEDIATE",
  ],
  [
    "NOT DEFERRABLE",
    "CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t ADD PRIMARY KEY USING INDEX i NOT DEFERRABLE",
  ],
  [
    "the default sort order, operator class and collation written out",
    'CREATE UNIQUE INDEX i ON t (a int4_ops ASC NULLS LAST, c COLLATE "default" text_ops); ALTER TABLE t ADD UNIQUE USING INDEX i',
  ],
  [
    "CLUSTER ON and REPLICA IDENTITY follow the rename",
    "ALTER TABLE t ALTER COLUMN a SET NOT NULL; CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t CLUSTER ON i; ALTER TABLE t REPLICA IDENTITY USING INDEX i; ALTER TABLE t ADD CONSTRAINT k UNIQUE USING INDEX i",
  ],
  [
    "the key is referenced",
    "CREATE UNIQUE INDEX i ON t (a); CREATE TABLE u (x integer REFERENCES t (a)); ALTER TABLE t ADD CONSTRAINT k UNIQUE USING INDEX i",
  ],
  [
    "two actions of one statement",
    "CREATE UNIQUE INDEX i ON t (a); CREATE UNIQUE INDEX j ON t (b); ALTER TABLE t ADD PRIMARY KEY USING INDEX i, ADD CONSTRAINT x UNIQUE USING INDEX j",
  ],
  [
    "the adopted constraint is dropped",
    "CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t ADD CONSTRAINT k UNIQUE USING INDEX i; ALTER TABLE t DROP CONSTRAINT k",
  ],
  [
    "the adopted constraint is renamed",
    "CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t ADD UNIQUE USING INDEX i; ALTER TABLE t RENAME CONSTRAINT i TO z",
  ],
];

/** Each refusal: the SQL after the setup, its SQLSTATE, and the diagnostic code of the replay. */
const refusals: readonly (readonly [name: string, sql: string, state: string, code: string])[] = [
  [
    "an index that is not unique",
    "CREATE INDEX i ON t (a); ALTER TABLE t ADD UNIQUE USING INDEX i",
    "42809",
    "IncompatibleChange",
  ],
  [
    "a partial index",
    "CREATE UNIQUE INDEX i ON t (a) WHERE a > 0; ALTER TABLE t ADD UNIQUE USING INDEX i",
    "42809",
    "IncompatibleChange",
  ],
  [
    "an expression index",
    "CREATE UNIQUE INDEX i ON t ((a + 1)); ALTER TABLE t ADD UNIQUE USING INDEX i",
    "42809",
    "IncompatibleChange",
  ],
  [
    "a descending column",
    "CREATE UNIQUE INDEX i ON t (b, a DESC); ALTER TABLE t ADD UNIQUE USING INDEX i",
    "42809",
    "IncompatibleChange",
  ],
  [
    "NULLS FIRST",
    "CREATE UNIQUE INDEX i ON t (a NULLS FIRST); ALTER TABLE t ADD UNIQUE USING INDEX i",
    "42809",
    "IncompatibleChange",
  ],
  [
    "an operator class that is not the default",
    "CREATE UNIQUE INDEX i ON t (c text_pattern_ops); ALTER TABLE t ADD PRIMARY KEY USING INDEX i",
    "42809",
    "IncompatibleChange",
  ],
  [
    "a collation that is not the column's",
    'CREATE UNIQUE INDEX i ON t (c COLLATE "C"); ALTER TABLE t ADD UNIQUE USING INDEX i',
    "42809",
    "IncompatibleChange",
  ],
  [
    "an index of a constraint",
    "ALTER TABLE t ADD CONSTRAINT k UNIQUE (a); ALTER TABLE t ADD CONSTRAINT z UNIQUE USING INDEX k",
    "55000",
    "IncompatibleChange",
  ],
  [
    "an index of an exclusion constraint",
    "CREATE TABLE u (a integer, EXCLUDE USING btree (a WITH =)); ALTER TABLE u ADD UNIQUE USING INDEX u_a_excl",
    "55000",
    "IncompatibleChange",
  ],
  [
    "the old name of an adopted index",
    "CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t ADD CONSTRAINT k UNIQUE USING INDEX i; ALTER TABLE t ADD PRIMARY KEY USING INDEX i",
    "42704",
    "UndeclaredIndex",
  ],
  [
    "an index of another table",
    "CREATE TABLE u (a integer); CREATE UNIQUE INDEX i ON u (a); ALTER TABLE t ADD UNIQUE USING INDEX i",
    "55000",
    "IncompatibleChange",
  ],
  ["a missing index", "ALTER TABLE t ADD UNIQUE USING INDEX nope", "42704", "UndeclaredIndex"],
  ["a table", "ALTER TABLE t ADD UNIQUE USING INDEX t", "42809", "IncompatibleChange"],
  [
    "a second primary key",
    "CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t ADD PRIMARY KEY (b); ALTER TABLE t ADD PRIMARY KEY USING INDEX i",
    "42P16",
    "IncompatibleChange",
  ],
  [
    "a constraint name that a relation has",
    "CREATE UNIQUE INDEX i ON t (a); CREATE UNIQUE INDEX j ON t (b); ALTER TABLE t ADD CONSTRAINT j UNIQUE USING INDEX i",
    "42P07",
    "RelationNameCollision",
  ],
  [
    "a primary key over a NOT VALID NOT NULL",
    "ALTER TABLE t ADD CONSTRAINT nn NOT NULL a NOT VALID; CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t ADD PRIMARY KEY USING INDEX i",
    "55000",
    "IncompatibleChange",
  ],
  [
    "a primary key over a NO INHERIT NOT NULL",
    "ALTER TABLE t ADD CONSTRAINT nn NOT NULL a NO INHERIT; CREATE UNIQUE INDEX i ON t (a); ALTER TABLE t ADD PRIMARY KEY USING INDEX i",
    "55000",
    "IncompatibleChange",
  ],
];

/** Statements PostgreSQL refuses, which the parser refuses too (42601 or 0A000). */
const unparsed: readonly string[] = [
  "ALTER TABLE t ADD UNIQUE USING INDEX i INCLUDE (b)",
  "ALTER TABLE t ADD UNIQUE USING INDEX public.i",
  "ALTER TABLE t ADD UNIQUE USING INDEX i NOT VALID",
  "ALTER TABLE t ADD UNIQUE USING INDEX i NO INHERIT",
  "ALTER TABLE t ADD UNIQUE USING INDEX i NOT ENFORCED",
  "ALTER TABLE t ADD UNIQUE USING INDEX i NOT DEFERRABLE INITIALLY DEFERRED",
  "ALTER TABLE t ADD UNIQUE NULLS NOT DISTINCT USING INDEX i",
  "ALTER TABLE t ADD FOREIGN KEY USING INDEX i",
];

const rejected = async (client: { query: (sql: string) => Promise<unknown> }, sql: string) =>
  (await client.query(sql).then(
    () => assert.fail(`${sql} was accepted`),
    (error: unknown) => error,
  )) as { code: string; message: string };

export const usingIndexTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql] of forms) {
    native(`using index: ${name}, replayed and written back, gives the catalog of the SQL`, () =>
      server.withDatabase(async (client) => {
        await client.query(setup + sql);
        const direct = await catalogSnapshot(client);
        const written = await throughModel(setup + sql);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await catalogSnapshot(other), direct, written);
        });
      }),
    );
  }

  for (const [name, sql, state, code] of refusals) {
    native(`using index: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        const statements = sql.split("; ");
        const failing = statements[statements.length - 1]!;
        await client.query(setup + statements.slice(0, -1).join("; "));
        const refusal = await rejected(client, failing);
        assert.equal(refusal.code, state);
        const error = (await Effect.runPromise(
          Effect.flip(replay(setup + sql)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => [item.code, item.message.replace(/^.*?: /, "")]),
          [[code, refusal.message]],
        );
      }),
    );
  }

  native("using index: the parser refuses what PostgreSQL's grammar refuses", () =>
    server.withDatabase(async (client) => {
      for (const sql of unparsed) {
        await client.query(setup + "CREATE UNIQUE INDEX i ON t (a)");
        assert.ok(["0A000", "42601"].includes((await rejected(client, sql)).code), sql);
        await client.query("DROP TABLE t");
        assert.ok(await Effect.runPromise(Effect.flip(dialect.parse(setup + sql))), sql);
      }
    }),
  );

  native("using index: the tablespace of the index becomes the constraint's", () =>
    server.withDatabase(async (client) => {
      const directory = await mkdtemp(join(tmpdir(), "uncutsql-using-index-"));
      const space = `uncutsql_ui_${process.pid}`;
      try {
        await client.query(`CREATE TABLESPACE ${space} LOCATION '${directory}'`);
        const sql = `${setup}CREATE UNIQUE INDEX i ON t (a) TABLESPACE ${space}; ALTER TABLE t ADD CONSTRAINT k UNIQUE USING INDEX i`;
        await client.query(sql);
        const direct = await catalogSnapshot(client);
        const row = (direct.indexes as readonly { name: string; tablespace: string }[]).find(
          (item) => item.name === "k",
        );
        assert.equal(row?.tablespace, space);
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
