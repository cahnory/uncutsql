// EXCLUDE constraints (ADR 0056 Decision 3.3, PGT-05-5): the replay, written back by
// `fromDatabaseSchema`, gives the catalog of the SQL (`contype x`, its operators and its index),
// the refusals carry PostgreSQL's messages, and the dependents (renames, retypes, drops,
// `CLUSTER ON`, `REPLICA IDENTITY`) follow PostgreSQL. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { tableConstraintNames } from "../../src/migration/names.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const setup =
  "CREATE TABLE t (a integer, b integer, c text, r int4range, s int4range, arr integer[]);\n";

/** Each form: its SQL over `setup`; the catalog is compared with the written-back model's. */
const forms: readonly (readonly [name: string, sql: string])[] = [
  ["btree, the default method", "ALTER TABLE t ADD EXCLUDE (a WITH =)"],
  [
    "named, operator written with OPERATOR",
    "ALTER TABLE t ADD CONSTRAINT x EXCLUDE (a WITH OPERATOR(pg_catalog.=))",
  ],
  [
    "btree with an expression, collation, operator class and ordering",
    'ALTER TABLE t ADD EXCLUDE (c COLLATE "C" text_pattern_ops DESC NULLS LAST WITH =, (a + 1) WITH =)',
  ],
  ["the default operator class written", "ALTER TABLE t ADD EXCLUDE (a int4_ops WITH =)"],
  [
    "gist with ranges, INCLUDE, WITH, WHERE and DEFERRABLE",
    "ALTER TABLE t ADD CONSTRAINT x EXCLUDE USING gist (r WITH &&, s WITH &&) INCLUDE (a) WITH (fillfactor = 70) WHERE (a > 0) DEFERRABLE INITIALLY DEFERRED",
  ],
  [
    "gist with the default tablespace",
    "ALTER TABLE t ADD EXCLUDE USING gist (r WITH &&) USING INDEX TABLESPACE pg_default",
  ],
  ["hash", "ALTER TABLE t ADD EXCLUDE USING hash (a WITH =)"],
  ["spgist", "ALTER TABLE t ADD EXCLUDE USING spgist (r WITH &&)"],
  [
    "CREATE TABLE with two constraints and an unnamed one deriving its name",
    "CREATE TABLE u (a integer, r int4range, EXCLUDE (a WITH =), EXCLUDE USING gist (r WITH &&), EXCLUDE ((a * 2) WITH =))",
  ],
  [
    "two unnamed constraints on the same column take excl and excl1",
    "ALTER TABLE t ADD EXCLUDE (a WITH =); ALTER TABLE t ADD EXCLUDE (a WITH =) WHERE (a > 0); ALTER TABLE t ADD EXCLUDE (a WITH =) INCLUDE (b)",
  ],
  [
    "column renamed",
    "ALTER TABLE t ADD CONSTRAINT x EXCLUDE ((a + b) WITH =) INCLUDE (c) WHERE (b > 0); ALTER TABLE t RENAME COLUMN b TO z",
  ],
  [
    "column retyped rebuilds the constraint",
    "ALTER TABLE t ADD CONSTRAINT x EXCLUDE (a WITH =) DEFERRABLE; ALTER TABLE t ALTER COLUMN a TYPE bigint",
  ],
  [
    "column dropped drops the constraint",
    "ALTER TABLE t ADD CONSTRAINT x EXCLUDE (a WITH =) INCLUDE (b); ALTER TABLE t DROP COLUMN b",
  ],
  [
    "constraint renamed and dropped",
    "ALTER TABLE t ADD CONSTRAINT x EXCLUDE (a WITH =); ALTER TABLE t RENAME CONSTRAINT x TO y; ALTER TABLE t ADD CONSTRAINT z EXCLUDE (b WITH =); ALTER TABLE t DROP CONSTRAINT z",
  ],
  [
    "CLUSTER ON the index of a btree exclusion",
    "ALTER TABLE t ADD CONSTRAINT x EXCLUDE (a WITH =); ALTER TABLE t CLUSTER ON x",
  ],
  [
    "CLUSTER ON the index of a gist exclusion",
    "ALTER TABLE t ADD CONSTRAINT x EXCLUDE USING gist (r WITH &&); ALTER TABLE t CLUSTER ON x",
  ],
  [
    "ALTER INDEX on the index of an exclusion",
    "ALTER TABLE t ADD CONSTRAINT x EXCLUDE (a WITH =); ALTER INDEX x SET (fillfactor = 70); ALTER INDEX x SET TABLESPACE pg_default",
  ],
];

/**
 * Statements PostgreSQL refuses at run time and replay refuses with the same message, by SQLSTATE:
 * `[name, sql, code, expected diagnostic codes]`.
 */
const refusals: readonly (readonly [
  name: string,
  sql: string,
  code: string,
  diagnostic: string,
])[] = [
  [
    "a method without exclusion support",
    "ALTER TABLE t ADD EXCLUDE USING gin (arr WITH &&)",
    "0A000",
    "UnsupportedIndexMethodOption",
  ],
  [
    "a method without exclusion support, brin",
    "ALTER TABLE t ADD EXCLUDE USING brin (a WITH =)",
    "0A000",
    "UnsupportedIndexMethodOption",
  ],
  [
    "a missing parameter",
    "ALTER TABLE t ADD EXCLUDE (a WITH =) WITH (nope = 1)",
    "22023",
    "IncompatibleChange",
  ],
  [
    "fillfactor below its range",
    "ALTER TABLE t ADD EXCLUDE USING gist (r WITH &&) WITH (fillfactor = 9)",
    "22023",
    "IncompatibleChange",
  ],
];

/** Refused by PostgreSQL with a message that replay words without quotes around the method. */
const methodLimits: readonly (readonly [sql: string, text: string])[] = [
  [
    "ALTER TABLE t ADD EXCLUDE USING hash (a WITH =, b WITH =)",
    "does not support multicolumn indexes",
  ],
  [
    "ALTER TABLE t ADD EXCLUDE USING hash (a WITH =) INCLUDE (b)",
    "does not support included columns",
  ],
];

/** Statements PostgreSQL's grammar refuses (42601), which the parser refuses too. */
const unparsed: readonly string[] = [
  "ALTER TABLE t ADD EXCLUDE (a)",
  "ALTER TABLE t ADD EXCLUDE ()",
  "ALTER TABLE t ADD EXCLUDE (a WITH =) WHERE a > 0",
  "ALTER TABLE t ADD EXCLUDE (a WITH =) WITH (fillfactor = 70) INCLUDE (b)",
  "ALTER TABLE t ADD EXCLUDE (a WITH =) WITH (toast.fillfactor = 70)",
];

export const rejected = async (client: { query: (sql: string) => Promise<unknown> }, sql: string) =>
  (await client.query(sql).then(
    () => assert.fail(`${sql} was accepted`),
    (error: unknown) => error,
  )) as { code: string; message: string };

export const excludeTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql] of forms) {
    native(`exclude: ${name}, replayed and written back, gives the catalog of the SQL`, () =>
      server.withDatabase(async (client) => {
        await client.query(setup + sql);
        const direct = await catalogSnapshot(client);
        const exclusions = (
          direct.constraints as readonly { operators: readonly string[]; type: string }[]
        ).filter((item) => item.type === "x");
        for (const item of exclusions) {
          assert.ok(item.operators.length > 0, "the snapshot reports the operators");
        }
        const written = await throughModel(setup + sql);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await catalogSnapshot(other), direct, written);
        });
      }),
    );
  }

  native("exclude: the derived names are PostgreSQL's, collisions included", () =>
    server.withDatabase(async (client) => {
      const sql =
        "ALTER TABLE t ADD EXCLUDE (a WITH =); ALTER TABLE t ADD EXCLUDE (a WITH =) WHERE (a > 0); ALTER TABLE t ADD EXCLUDE ((a + b) WITH =) INCLUDE (c); ALTER TABLE t ADD EXCLUDE USING gist (r WITH &&, s WITH &&)";
      await client.query(setup + sql);
      const rows = (await catalogSnapshot(client)).constraints as readonly {
        name: string;
        type: string;
      }[];
      const model = Effect.runSync(
        Effect.flatMap(dialect.parse(setup + sql), (ast) => dialect.toDatabaseSchema(ast)),
      );
      assert.deepEqual(
        tableConstraintNames(model.tables[0]!)
          .map((item) => item.name)
          .toSorted(),
        rows.filter((item) => item.type === "x").map((item) => item.name),
      );
    }),
  );

  for (const [name, sql, code, diagnostic] of refusals) {
    native(`exclude: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        await client.query(setup);
        const refusal = await rejected(client, sql);
        assert.equal(refusal.code, code);
        const error = (await Effect.runPromise(
          Effect.flip(replay(setup + sql)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => [item.code, item.message]),
          [[diagnostic, `ALTER TABLE public.t: ${refusal.message}`]],
        );
      }),
    );
  }

  for (const [sql, text] of methodLimits) {
    native(`exclude: ${text} (${sql}) is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        await client.query(setup);
        const refusal = await rejected(client, sql);
        assert.equal(refusal.code, "0A000");
        const error = (await Effect.runPromise(
          Effect.flip(replay(setup + sql)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => item.message.replace("ALTER TABLE public.t: ", "")),
          [refusal.message.replaceAll('"', "")],
        );
      }),
    );
  }

  native(
    "exclude: CLUSTER ON a partial exclusion index and REPLICA IDENTITY USING it are refused",
    () =>
      server.withDatabase(async (client) => {
        await client.query(
          `${setup}ALTER TABLE t ADD CONSTRAINT x EXCLUDE (a WITH =) WHERE (a > 0)`,
        );
        for (const action of ["CLUSTER ON x", "REPLICA IDENTITY USING INDEX x"]) {
          const refusal = await rejected(client, `ALTER TABLE t ${action}`);
          const error = (await Effect.runPromise(
            Effect.flip(
              replay(
                `${setup}ALTER TABLE t ADD CONSTRAINT x EXCLUDE (a WITH =) WHERE (a > 0); ALTER TABLE t ${action}`,
              ),
            ),
          )) as SchemaDiffError;
          assert.deepEqual(
            error.diagnostics.map((item) => item.message.includes(refusal.message)),
            [true],
            `${action}: ${refusal.message} / ${JSON.stringify(error.diagnostics)}`,
          );
        }
      }),
  );

  native("exclude: an undeclared column is refused as PostgreSQL refuses it", () =>
    server.withDatabase(async (client) => {
      const sql = "CREATE TABLE u (a integer, EXCLUDE (nope WITH =))";
      assert.equal((await rejected(client, sql)).code, "42703");
      const error = (await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError;
      assert.ok(error.diagnostics.some((item) => item.code === "UndeclaredColumn"));
    }),
  );

  native("exclude: operators are recorded as written, not checked (a known limit)", () =>
    server.withDatabase(async (client) => {
      const sql = "ALTER TABLE t ADD EXCLUDE (a WITH <>)";
      await client.query(setup);
      assert.equal((await rejected(client, sql)).code, "42809");
      assert.ok(await Effect.runPromise(replay(setup + sql)));
    }),
  );

  native("exclude: the parser refuses what PostgreSQL's grammar refuses", () =>
    server.withDatabase(async (client) => {
      for (const sql of unparsed) {
        await client.query(setup);
        assert.equal((await rejected(client, sql)).code, "42601", sql);
        await client.query("DROP TABLE t");
        assert.ok(await Effect.runPromise(Effect.flip(dialect.parse(setup + sql))), sql);
      }
    }),
  );
};
