// WITHOUT OVERLAPS keys, PERIOD foreign keys and ON DELETE SET NULL | SET DEFAULT (columns) (ADR 0056
// Decision 2.1, PGT-05-6): the replay, written back by `fromDatabaseSchema`, gives the catalog of
// the SQL (`conperiod`, `confdelsetcols`, the GiST index of a temporal key, the trigger states),
// and the refusals carry PostgreSQL's messages. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { catalogSnapshot } from "./catalog.ts";
import { rejected } from "./exclude.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const gist = "CREATE EXTENSION btree_gist;\n";
const parent = "CREATE TABLE p (a integer, r int4range, PRIMARY KEY (a, r WITHOUT OVERLAPS));\n";
const keyed = "CREATE TABLE q (a integer, b integer, PRIMARY KEY (a, b));\n";

/** Each form: its SQL; the catalog is compared with the written-back model's. */
const forms: readonly (readonly [name: string, sql: string])[] = [
  [
    "UNIQUE and PRIMARY KEY with a scalar column and a range",
    `${gist}CREATE TABLE t (a integer, r int4range, b text, s daterange, UNIQUE (a, r WITHOUT OVERLAPS), CONSTRAINT x PRIMARY KEY (b, s WITHOUT OVERLAPS))`,
  ],
  [
    "multirange column, several scalar columns, INCLUDE and WITH",
    `${gist}CREATE TABLE t (a integer, b uuid, c text, m int4multirange, UNIQUE (a, b, m WITHOUT OVERLAPS) INCLUDE (c) WITH (buffering = on, fillfactor = 70))`,
  ],
  [
    "two range columns need no extension",
    "CREATE TABLE t (r int4range, s tstzrange, UNIQUE (r, s WITHOUT OVERLAPS))",
  ],
  [
    "NULLS NOT DISTINCT and the default tablespace",
    `${gist}CREATE TABLE t (a integer, r int4range, UNIQUE NULLS NOT DISTINCT (a, r WITHOUT OVERLAPS) USING INDEX TABLESPACE pg_default)`,
  ],
  [
    "deferrable keys",
    `${gist}CREATE TABLE t (a integer, r int4range, UNIQUE (a, r WITHOUT OVERLAPS) DEFERRABLE);\nCREATE TABLE u (a integer, r int4range, CONSTRAINT y PRIMARY KEY (a, r WITHOUT OVERLAPS) DEFERRABLE INITIALLY DEFERRED)`,
  ],
  [
    "ALTER TABLE ADD",
    `${gist}CREATE TABLE t (a integer, r int4range);\nALTER TABLE t ADD UNIQUE (a, r WITHOUT OVERLAPS);\nCREATE TABLE u (a integer, r int4range);\nALTER TABLE u ADD CONSTRAINT k PRIMARY KEY (a, r WITHOUT OVERLAPS)`,
  ],
  [
    "a primary key makes its columns NOT NULL",
    `${gist}CREATE TABLE t (a integer, r int4range, PRIMARY KEY (a, r WITHOUT OVERLAPS))`,
  ],
  [
    "column renamed and retyped",
    `${gist}CREATE TABLE t (a integer, r int4range, UNIQUE (a, r WITHOUT OVERLAPS)); ALTER TABLE t RENAME COLUMN r TO during; ALTER TABLE t ALTER COLUMN a TYPE bigint`,
  ],
  [
    "the index parameters and tablespace of the key are altered",
    `${gist}CREATE TABLE t (a integer, r int4range, CONSTRAINT x UNIQUE (a, r WITHOUT OVERLAPS)); ALTER INDEX x SET (fillfactor = 60); ALTER INDEX x SET TABLESPACE pg_default`,
  ],
  [
    "CLUSTER ON the index of a temporal key",
    `${gist}CREATE TABLE t (a integer, r int4range, CONSTRAINT x UNIQUE (a, r WITHOUT OVERLAPS)); ALTER TABLE t CLUSTER ON x`,
  ],
  [
    "PERIOD foreign key, referenced columns omitted and listed",
    `${gist}${parent}CREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, PERIOD r) REFERENCES p);\nCREATE TABLE d (a integer, s int4range, CONSTRAINT dk FOREIGN KEY (a, PERIOD s) REFERENCES p (a, PERIOD r) ON DELETE NO ACTION ON UPDATE NO ACTION)`,
  ],
  [
    "PERIOD foreign key to a UNIQUE key, MATCH FULL, deferrable, NOT VALID",
    `${gist}CREATE TABLE p (a integer, r int4range, UNIQUE (a, r WITHOUT OVERLAPS));\nCREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, PERIOD r) REFERENCES p (a, PERIOD r) MATCH FULL DEFERRABLE INITIALLY DEFERRED);\nALTER TABLE c ADD CONSTRAINT n FOREIGN KEY (a, PERIOD r) REFERENCES p (a, PERIOD r) NOT VALID`,
  ],
  [
    "PERIOD foreign key NOT ENFORCED, columns in another order",
    `${gist}CREATE TABLE p (a integer, b integer, r int4range, PRIMARY KEY (a, b, r WITHOUT OVERLAPS));\nCREATE TABLE c (a integer, b integer, r int4range, FOREIGN KEY (b, a, PERIOD r) REFERENCES p (b, a, PERIOD r) NOT ENFORCED)`,
  ],
  [
    "PERIOD foreign key follows a rename and a retype of both sides",
    `${gist}${parent}CREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, PERIOD r) REFERENCES p); ALTER TABLE p RENAME COLUMN r TO during; ALTER TABLE c RENAME COLUMN r TO during; ALTER TABLE p ALTER COLUMN a TYPE bigint`,
  ],
  [
    "ON DELETE SET NULL and SET DEFAULT with columns",
    `${keyed}CREATE TABLE c (a integer, b integer, FOREIGN KEY (a, b) REFERENCES q ON DELETE SET NULL (b));\nCREATE TABLE d (a integer, b integer, CONSTRAINT dk FOREIGN KEY (a, b) REFERENCES q (a, b) MATCH FULL ON DELETE SET DEFAULT (a, b) ON UPDATE CASCADE);\nCREATE TABLE e (a integer, b integer, FOREIGN KEY (a, b) REFERENCES q ON DELETE SET NULL (b, b))`,
  ],
  [
    "ON DELETE SET NULL (column) in a column constraint and in ALTER TABLE",
    `${keyed}CREATE TABLE r (a integer, b integer, UNIQUE (a));\nCREATE TABLE c (a integer REFERENCES r (a) ON DELETE SET NULL (a), b integer);\nCREATE TABLE d (a integer, b integer);\nALTER TABLE d ADD FOREIGN KEY (a, b) REFERENCES q ON DELETE SET DEFAULT (a)`,
  ],
  [
    "the column list follows a rename, a retype and NOT ENFORCED",
    `${keyed}CREATE TABLE c (a integer, b integer, FOREIGN KEY (a, b) REFERENCES q ON DELETE SET NULL (a) NOT ENFORCED); ALTER TABLE c RENAME COLUMN a TO z; ALTER TABLE c ALTER COLUMN z TYPE bigint`,
  ],
];

/**
 * Statements PostgreSQL refuses at run time and replay refuses with the same message, by SQLSTATE:
 * `[name, sql, code, diagnostic code]`. The message of the diagnostic ends with PostgreSQL's.
 */
const refusals: readonly (readonly [
  name: string,
  sql: string,
  code: string,
  diagnostic: string,
])[] = [
  [
    "one column",
    "CREATE TABLE t (r int4range, UNIQUE (r WITHOUT OVERLAPS))",
    "42601",
    "IncompatibleChange",
  ],
  [
    "a last column that is not a range",
    `${gist}CREATE TABLE t (a integer, r integer, UNIQUE (a, r WITHOUT OVERLAPS))`,
    "42804",
    "IncompatibleChange",
  ],
  [
    "a scalar column without btree_gist",
    "CREATE TABLE t (a integer, r int4range, PRIMARY KEY (a, r WITHOUT OVERLAPS))",
    "42704",
    "UndeclaredOperatorClass",
  ],
  [
    "a scalar column of a type no extension covers",
    `${gist}CREATE TABLE t (a text[], r int4range, UNIQUE (a, r WITHOUT OVERLAPS))`,
    "42704",
    "UndeclaredOperatorClass",
  ],
  [
    "ADD of a key without btree_gist",
    "CREATE TABLE t (a integer, r int4range);\nALTER TABLE t ADD UNIQUE (a, r WITHOUT OVERLAPS)",
    "42704",
    "UndeclaredOperatorClass",
  ],
  [
    "a key not marked WITHOUT OVERLAPS, referenced with PERIOD",
    `${gist}CREATE TABLE p (a integer, r int4range, PRIMARY KEY (a, r));\nCREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, PERIOD r) REFERENCES p (a, PERIOD r))`,
    "42830",
    "MissingReferencedKey",
  ],
  [
    "the primary key is not marked WITHOUT OVERLAPS, PERIOD without a list",
    `${gist}CREATE TABLE p (a integer, r int4range, PRIMARY KEY (a, r));\nCREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, PERIOD r) REFERENCES p)`,
    "42704",
    "IncompatibleChange",
  ],
  [
    "a temporal primary key referenced without PERIOD",
    `${gist}${parent}CREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, r) REFERENCES p)`,
    "42830",
    "IncompatibleChange",
  ],
  [
    "a temporal primary key referenced with its columns and without PERIOD",
    `${gist}${parent}CREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, r) REFERENCES p (a, r))`,
    "42830",
    "IncompatibleChange",
  ],
  [
    "PERIOD on a column that is not the key's",
    `${gist}CREATE TABLE p (a integer, r int4range, s int4range, PRIMARY KEY (a, r, s WITHOUT OVERLAPS));\nCREATE TABLE c (a integer, r int4range, s int4range, FOREIGN KEY (a, s, PERIOD r) REFERENCES p (a, s, PERIOD r))`,
    "42830",
    "MissingReferencedKey",
  ],
  ...(["CASCADE", "SET NULL", "SET NULL (a)", "SET DEFAULT", "RESTRICT"] as const).map(
    (action) =>
      [
        `ON DELETE ${action} of a PERIOD key`,
        `${gist}${parent}CREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, PERIOD r) REFERENCES p ON DELETE ${action})`,
        "0A000",
        "IncompatibleChange",
      ] as const,
  ),
  ...(["CASCADE", "SET NULL", "SET DEFAULT", "RESTRICT"] as const).map(
    (action) =>
      [
        `ON UPDATE ${action} of a PERIOD key`,
        `${gist}${parent}CREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, PERIOD r) REFERENCES p ON UPDATE ${action})`,
        "0A000",
        "IncompatibleChange",
      ] as const,
  ),
  [
    "a column list outside the foreign key's columns",
    `${keyed}CREATE TABLE c (a integer, b integer, z integer, FOREIGN KEY (a, b) REFERENCES q ON DELETE SET NULL (z))`,
    "42P10",
    "IncompatibleChange",
  ],
  [
    "a column list outside the column constraint's column",
    `${keyed}CREATE TABLE r (a integer UNIQUE);\nCREATE TABLE c (a integer REFERENCES r (a) ON DELETE SET NULL (b), b integer)`,
    "42P10",
    "IncompatibleChange",
  ],
  [
    "a column list naming an undeclared column",
    `${keyed}CREATE TABLE c (a integer, b integer, FOREIGN KEY (a, b) REFERENCES q ON DELETE SET NULL (nope))`,
    "42703",
    "UndeclaredColumn",
  ],
  [
    "a column list outside the columns of an added foreign key",
    `${keyed}CREATE TABLE c (a integer, b integer, z integer);\nALTER TABLE c ADD FOREIGN KEY (a, b) REFERENCES q ON DELETE SET NULL (z)`,
    "42P10",
    "IncompatibleChange",
  ],
];

/** Statements PostgreSQL's grammar refuses (42601) and the parser refuses too. */
const unparsed: readonly string[] = [
  "CREATE TABLE c (r int4range, FOREIGN KEY (PERIOD r) REFERENCES p)",
  "CREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, r PERIOD) REFERENCES p)",
  "CREATE TABLE t (a integer, r int4range, UNIQUE (a WITHOUT OVERLAPS, r))",
  "CREATE TABLE t (a integer, r int4range, UNIQUE (a, r WITHOUT OVERLAPS, b))",
  "CREATE TABLE c (a integer, b integer, FOREIGN KEY (a, b) REFERENCES q ON DELETE SET NULL ())",
  "CREATE TABLE c (a integer, b integer, FOREIGN KEY (a, b) REFERENCES q ON DELETE CASCADE (a))",
];

/** The last statement of a document, which a refusal is about. */
const lastStatement = (sql: string): { head: string; last: string } => {
  const cut = sql.lastIndexOf(";\n");
  return cut === -1
    ? { head: "", last: sql }
    : { head: sql.slice(0, cut + 2), last: sql.slice(cut + 2) };
};

export const temporalKeyTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql] of forms) {
    native(`temporal keys: ${name}, replayed and written back, give the catalog of the SQL`, () =>
      server.withDatabase(async (client) => {
        await client.query(sql);
        const direct = await catalogSnapshot(client);
        const written = await throughModel(sql);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await catalogSnapshot(other), direct, written);
        });
      }),
    );
  }

  native("temporal keys: conperiod and confdelsetcols are in the catalog snapshot", () =>
    server.withDatabase(async (client) => {
      await client.query(
        `${gist}${parent}CREATE TABLE c (a integer, r int4range, FOREIGN KEY (a, PERIOD r) REFERENCES p);\n${keyed}CREATE TABLE d (a integer, b integer, FOREIGN KEY (a, b) REFERENCES q ON DELETE SET NULL (b))`,
      );
      const rows = (await catalogSnapshot(client)).constraints as readonly {
        deleteSetColumns: readonly string[];
        name: string;
        period: boolean;
      }[];
      const byName = (name: string) => rows.find((item) => item.name === name)!;
      assert.equal(byName("p_pkey").period, true);
      assert.equal(byName("c_a_r_fkey").period, true);
      assert.equal(byName("q_pkey").period, false);
      assert.deepEqual(byName("d_a_b_fkey").deleteSetColumns, ["b"]);
      assert.deepEqual(byName("c_a_r_fkey").deleteSetColumns, []);
    }),
  );

  for (const [name, sql, code, diagnostic] of refusals) {
    native(`temporal keys: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        const { head, last } = lastStatement(sql);
        await client.query(head);
        const refusal = await rejected(client, last);
        assert.equal(refusal.code, code);
        const error = (await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => [item.code, item.message.endsWith(refusal.message)]),
          [[diagnostic, true]],
          `${refusal.message} / ${JSON.stringify(error.diagnostics)}`,
        );
      }),
    );
  }

  native("temporal keys: the parser refuses what PostgreSQL's grammar refuses", () =>
    server.withDatabase(async (client) => {
      for (const sql of unparsed) {
        await client.query("DROP TABLE IF EXISTS q; DROP TABLE IF EXISTS p");
        await client.query(
          `${keyed}${parent.replace("PRIMARY KEY (a, r WITHOUT OVERLAPS)", "PRIMARY KEY (a)")}`,
        );
        assert.equal((await rejected(client, sql)).code, "42601", sql);
        assert.ok(await Effect.runPromise(Effect.flip(replay(sql))), sql);
      }
    }),
  );
};
