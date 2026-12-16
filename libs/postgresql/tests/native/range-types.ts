// Range types (ADR 0057 Decision 5.5): the refusals carry PostgreSQL's messages, the range and
// multirange types round-trip to the same catalog (`pg_type` and `pg_range`), the constructors
// resolve and `DROP TYPE` leaves the catalog that the replayed model gives. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { catalogSnapshot } from "./catalog.ts";
import { fromModel } from "./drop-cascade.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { diagnosticsOf, refusalOf } from "./types.ts";

/** What PostgreSQL refuses, with the code and the text of the diagnostic that the replay gives. */
const refusals: readonly {
  readonly code: string;
  /** What PostgreSQL's message contains. */
  readonly contains: string;
  /** What the message of the replay contains instead, where it is not PostgreSQL's. */
  readonly replayed?: string;
  readonly sql: string;
  /** The SQLSTATE of PostgreSQL. */
  readonly state: string;
}[] = [
  {
    code: "IncompatibleChange",
    contains: 'type attribute "subtype" is required',
    sql: 'CREATE TYPE r AS RANGE (COLLATION = "C")',
    state: "42601",
  },
  {
    code: "InvalidDataType",
    contains: "range collation specified but subtype does not support collation",
    sql: 'CREATE TYPE r AS RANGE (SUBTYPE = integer, COLLATION = "C")',
    state: "42809",
  },
  {
    code: "UndeclaredCollation",
    contains: 'collation "s.nope" for encoding "UTF8" does not exist',
    sql: "CREATE SCHEMA s; CREATE TYPE r AS RANGE (SUBTYPE = text, COLLATION = s.nope)",
    state: "42704",
  },
  {
    code: "IncompatibleChange",
    contains: 'operator class "text_ops" does not accept data type integer',
    sql: "CREATE TYPE r AS RANGE (SUBTYPE = integer, SUBTYPE_OPCLASS = text_ops)",
    state: "42804",
  },
  {
    code: "UndeclaredOperatorClass",
    contains: 'operator class "nope" does not exist for access method "btree"',
    sql: "CREATE TYPE r AS RANGE (SUBTYPE = integer, SUBTYPE_OPCLASS = nope)",
    state: "42704",
  },
  {
    code: "IncompatibleChange",
    contains: "cannot specify a canonical function without a pre-created shell type",
    sql: "CREATE TYPE r AS RANGE (SUBTYPE = integer, CANONICAL = int4range_canonical)",
    state: "42P17",
  },
  {
    code: "UndeclaredFunction",
    contains: "function nope(integer, integer) does not exist",
    sql: "CREATE TYPE r AS RANGE (SUBTYPE = integer, SUBTYPE_DIFF = nope)",
    state: "42883",
  },
  {
    code: "UndeclaredFunction",
    contains: "function float8mi(integer, integer) does not exist",
    sql: "CREATE TYPE r AS RANGE (SUBTYPE = integer, SUBTYPE_DIFF = float8mi)",
    state: "42883",
  },
  {
    code: "IncompatibleChange",
    contains: "int4pl(integer, integer) must return type double precision",
    sql: "CREATE TYPE r AS RANGE (SUBTYPE = integer, SUBTYPE_DIFF = int4pl)",
    state: "42P17",
  },
  {
    code: "DuplicateType",
    contains: 'type "r" already exists',
    sql: "CREATE TYPE r AS RANGE (SUBTYPE = integer); CREATE TYPE r AS RANGE (SUBTYPE = integer)",
    state: "42710",
  },
  {
    code: "DuplicateType",
    contains: 'type "x" already exists',
    sql: "CREATE TYPE r AS RANGE (SUBTYPE = integer, MULTIRANGE_TYPE_NAME = x); CREATE TYPE q AS RANGE (SUBTYPE = integer, MULTIRANGE_TYPE_NAME = x)",
    state: "42710",
  },
  {
    code: "DuplicateType",
    contains: 'type "r_multirange" already exists',
    sql: "CREATE TABLE r_multirange (a integer); CREATE TYPE r AS RANGE (SUBTYPE = integer)",
    state: "42710",
  },
  {
    code: "DuplicateType",
    contains: 'type "r_multirange" already exists',
    sql: "CREATE TYPE r_multirange AS ENUM ('a'); CREATE TYPE r AS RANGE (SUBTYPE = integer)",
    state: "42710",
  },
  {
    code: "DuplicateType",
    contains: 'type "r_multirange" already exists',
    replayed: "r_multirange",
    sql: "CREATE TYPE r AS RANGE (SUBTYPE = integer); CREATE TABLE r_multirange (a integer)",
    state: "42710",
  },
  {
    code: "DependentObject",
    contains: "cannot drop type r_multirange because type r requires it",
    replayed: "type public.r requires it",
    sql: "CREATE TYPE r AS RANGE (SUBTYPE = integer); DROP TYPE r_multirange",
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot drop type r because other objects depend on it",
    replayed: "depends on type public.r_multirange",
    sql: "CREATE TYPE r AS RANGE (SUBTYPE = integer); CREATE TABLE t (a r_multirange); DROP TYPE r",
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot drop type c because other objects depend on it",
    replayed: "range type public.r depends on type public.c",
    sql: "CREATE TYPE c AS (a integer); CREATE TYPE r AS RANGE (SUBTYPE = c); DROP TYPE c",
    state: "2BP01",
  },
  {
    code: "WrongObjectKind",
    contains: "r is not an enum",
    sql: "CREATE TYPE r AS RANGE (SUBTYPE = integer); ALTER TYPE r ADD VALUE 'a'",
    state: "42809",
  },
  {
    code: "UndeclaredType",
    contains: 'type "s" is only a shell',
    sql: "CREATE TYPE s; CREATE TYPE r AS RANGE (SUBTYPE = s)",
    state: "42704",
  },
];

const roundTrip = `CREATE SCHEMA app;
  CREATE TYPE plain AS RANGE (SUBTYPE = integer);
  CREATE TYPE pat AS RANGE (SUBTYPE = text, SUBTYPE_OPCLASS = text_pattern_ops, COLLATION = "C");
  CREATE TYPE def AS RANGE (SUBTYPE = text, SUBTYPE_OPCLASS = text_ops, COLLATION = "default");
  CREATE TYPE app.diff AS RANGE (SUBTYPE = float8, SUBTYPE_DIFF = float8mi, MULTIRANGE_TYPE_NAME = app.diffs);
  CREATE TYPE named AS RANGE (SUBTYPE = numeric(10, 2), MULTIRANGE_TYPE_NAME = nums);
  CREATE TYPE arr AS RANGE (SUBTYPE = integer[]);
  CREATE TYPE pt AS (x integer);
  CREATE TYPE over_pt AS RANGE (SUBTYPE = pt);
  CREATE TYPE s;
  CREATE TYPE s AS RANGE (SUBTYPE = date);
  CREATE TYPE on_range AS RANGE (SUBTYPE = int4range);
  CREATE TABLE t (id integer PRIMARY KEY, a plain, b plain_multirange, c app.diff, d nums, e plain[]);
  CREATE VIEW v AS SELECT plain(1, 2) AS a, plain(1, 2, '[]') AS b, plain_multirange() AS c,
    plain_multirange(plain(1, 2), plain(5, 6)) AS d, nums(named(1, 2)) AS e;`;

export const rangeTypesTests = (native: Native, server: NativeServer): void => {
  for (const { code, contains, replayed, sql, state } of refusals) {
    native(`${sql} is refused with PostgreSQL's ${state}`, () =>
      server.withDatabase(async (client) => {
        const refusal = await refusalOf(client, sql);
        assert.equal(refusal.code, state);
        assert.ok(refusal.message.includes(contains), refusal.message);
        const found = await diagnosticsOf(sql);
        assert.deepEqual(
          found.map((item) => item.code),
          [code],
        );
        assert.ok(found[0]!.message.includes(replayed ?? contains), found[0]!.message);
      }),
    );
  }

  native("range and multirange types round-trip to the same catalog", () =>
    server.withDatabase(async (client) => {
      await client.query(roundTrip);
      const expected = await catalogSnapshot(client);
      assert.ok(expected.types.some((type) => (type as { kind?: string }).kind === "r"));
      assert.ok(expected.types.some((type) => (type as { kind?: string }).kind === "m"));
      const written = fromModel(roundTrip);
      await server.withDatabase(async (other) => {
        await other.query(written);
        assert.deepEqual(await catalogSnapshot(other), expected);
      });
    }),
  );

  native("a shell type with a range type completes in place, as PostgreSQL does", () =>
    server.withDatabase(async (client) => {
      const sql = "CREATE TYPE s; CREATE TYPE s AS RANGE (SUBTYPE = date);";
      await client.query(sql);
      const expected = await catalogSnapshot(client);
      await server.withDatabase(async (other) => {
        await other.query(fromModel(sql));
        assert.deepEqual(await catalogSnapshot(other), expected);
      });
    }),
  );

  for (const drop of ["DROP TYPE r", "DROP TYPE c CASCADE", "DROP TYPE r CASCADE"]) {
    native(`${drop} leaves the catalog of the replayed model`, async () => {
      const setup = `CREATE TYPE c AS (a integer);
        CREATE TYPE r AS RANGE (SUBTYPE = c); CREATE TYPE q AS RANGE (SUBTYPE = integer);
        CREATE TABLE t (x r, y r_multirange, z q, k integer);`;
      const run = `${setup}\n${drop === "DROP TYPE r" ? "DROP TABLE t; DROP TYPE r" : drop};`;
      const remaining = await server.withDatabase(async (client) => {
        await client.query(run);
        return catalogSnapshot(client);
      });
      const rebuilt = await server.withDatabase(async (client) => {
        await client.query(fromModel(run));
        return catalogSnapshot(client);
      });
      assert.deepEqual(rebuilt, remaining);
    });
  }
};
