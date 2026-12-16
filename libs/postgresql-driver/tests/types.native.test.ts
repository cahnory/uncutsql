// Composite, range and shell types and typed tables in the driver (ADR 0057 Decision 5.10,
// PGE-11-2-c): `inspectDatabase` reads them into the model the replay of the same SQL builds, in
// the canonical form; base types stay refused; `extract` writes and replays them. The environment
// variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { diffStructures } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";
import { canonicalDatabaseSchema, dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import { setUpTransaction } from "../src/connection.ts";
import { extract as extractOperation, inspectDatabase } from "../src/index.ts";
import { listUserNamespaces } from "../src/inspect.ts";
import { baseTypeSql } from "./base-type.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const cases: readonly (readonly [name: string, sql: string])[] = [
  [
    "a composite type with a collated attribute and an attribute of another composite type",
    `CREATE COLLATION german (provider = icu, locale = 'de');
     CREATE TYPE point2 AS (x integer, y integer);
     CREATE TYPE shape AS (label text COLLATE "C", name text COLLATE german, origin point2,
       corners point2[], note varchar(10), tags text[])`,
  ],
  [
    "a range with a non-default opclass, a collation and a named multirange",
    `CREATE TYPE textspan AS RANGE (subtype = text, subtype_opclass = text_pattern_ops,
       collation = "C", multirange_type_name = textspans)`,
  ],
  [
    "ranges over several subtypes, with a subtype diff function",
    `CREATE TYPE floatspan AS RANGE (subtype = double precision, subtype_diff = float8mi);
     CREATE TYPE dayspan AS RANGE (subtype = date);
     CREATE TYPE moodspan AS RANGE (subtype = numeric)`,
  ],
  ["a shell type", `CREATE SCHEMA app; CREATE TYPE shelly; CREATE TYPE app.other`],
  [
    "a range of a composite-free subtype in another schema, and one over a domain",
    `CREATE SCHEMA app;
     CREATE DOMAIN app.small AS integer CHECK (VALUE > 0);
     CREATE TYPE app.smallspan AS RANGE (subtype = app.small)`,
  ],
  [
    "a column and an array column of a composite type and of a range type",
    `CREATE SCHEMA app;
     CREATE TYPE app.pair AS (a integer, b text);
     CREATE TYPE app.span AS RANGE (subtype = integer);
     CREATE TABLE t (id integer PRIMARY KEY, p app.pair, ps app.pair[], r app.span, rs app.span[],
       m app.span_multirange, ms app.span_multirange[])`,
  ],
  [
    "a domain over a composite type",
    `CREATE TYPE pair AS (a integer); CREATE DOMAIN pair_d AS pair; CREATE TABLE t (p pair_d)`,
  ],
  [
    "a typed table with WITH OPTIONS defaults and constraints",
    `CREATE TYPE person AS (id integer, name text COLLATE "C", age integer);
     CREATE TABLE people OF person (id WITH OPTIONS NOT NULL DEFAULT 0, age WITH OPTIONS
       DEFAULT 18 CHECK (age >= 0), PRIMARY KEY (id), CONSTRAINT named_name CHECK (name <> ''))`,
  ],
  [
    "ALTER TYPE ADD, DROP and ALTER ATTRIBUTE with CASCADE",
    `CREATE TYPE person AS (id integer, name text, age integer);
     CREATE TABLE people OF person;
     ALTER TYPE person ADD ATTRIBUTE email text COLLATE "C" CASCADE;
     ALTER TYPE person ALTER ATTRIBUTE age TYPE bigint CASCADE;
     ALTER TYPE person DROP ATTRIBUTE name CASCADE`,
  ],
];

/** The model `inspectDatabase` reads, in the canonical form of `canonicalDatabaseSchema`. */
const inspectedModel = async (client: pg.Client) => {
  await client.query("BEGIN");
  await Effect.runPromise(setUpTransaction(client));
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const read = await Effect.runPromise(inspectDatabase(client, scope));
  await client.query("COMMIT");
  return read;
};

const replayedModel = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

const canonicalReplayed = async (sql: string): Promise<DatabaseSchema> =>
  Effect.runPromise(canonicalDatabaseSchema(await replayedModel(sql)));

for (const [name, sql] of cases) {
  native(`inspect reads like replay: ${name}`, () =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      const read = await inspectedModel(client);
      const replayed = await canonicalReplayed(sql);
      assert.deepEqual(read.types, replayed.types);
      assert.deepEqual(read.tables, replayed.tables);
      assert.deepEqual(read.functions, replayed.functions);
      const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
      assert.deepEqual(diff.changes, []);
    }),
  );
}

native("a renamed range names its multirange and its constructors", () =>
  server.withDatabase(async (client) => {
    // CREATE TYPE cannot write the constructors of an earlier name, so there is no canonical form.
    const sql = "CREATE TYPE r1 AS RANGE (subtype = integer); ALTER TYPE r1 RENAME TO r2";
    await client.query(sql);
    const read = await inspectedModel(client);
    const replayed = await replayedModel(sql);
    assert.deepEqual(read.types, replayed.types);
    assert.deepEqual(read.types?.[0]?.definition["postgresql:constructor"], {
      name: "r1",
      schema: "public",
    });
    assert.deepEqual(read.types?.[0]?.definition["postgresql:multirange"], {
      name: "r1_multirange",
      schema: "public",
    });
    assert.deepEqual(read.functions, undefined);
  }),
);

native("the constructors of a range and of its multirange are not functions", () =>
  server.withDatabase(async (client) => {
    await client.query(`CREATE TYPE span AS RANGE (subtype = integer, multirange_type_name = spans);
      CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1'`);
    const read = await inspectedModel(client);
    assert.deepEqual(
      read.functions?.map((item) => item.name),
      ["f"],
    );
    assert.deepEqual(
      read.types?.map((item) => [item.name, item.kind]),
      [["span", "range"]],
    );
  }),
);

native("a comment on a composite, a range and a shell type is read", () =>
  server.withDatabase(async (client) => {
    await client.query(`CREATE TYPE pair AS (a integer); CREATE TYPE span AS RANGE (subtype = integer);
      CREATE TYPE shelly; COMMENT ON TYPE pair IS 'two'; COMMENT ON TYPE span IS 'a span';
      COMMENT ON TYPE shelly IS 'not yet'`);
    const read = await inspectedModel(client);
    assert.deepEqual(
      read.types?.map((item) => [item.name, item.comment]),
      [
        ["pair", "two"],
        ["shelly", "not yet"],
        ["span", "a span"],
      ],
    );
  }),
);

native("a base type is refused, whatever its I/O functions", () =>
  server.withDatabase(async (client) => {
    await client.query(baseTypeSql("shell"));
    await assert.rejects(
      inspectedModel(client),
      (error: Error) => error.message === "Unsupported live schema object type public.shell",
    );
  }),
);

native("the fingerprint of a database without these types is unchanged by the type queries", () =>
  server.withDatabase(async (client) => {
    await client.query("CREATE TABLE t (a integer); CREATE TYPE m AS ENUM ('a')");
    await client.query("BEGIN; SET LOCAL search_path = public");
    const scope = await Effect.runPromise(listUserNamespaces(client));
    const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
    await client.query("COMMIT");
    assert.deepEqual(
      fingerprint.relations.map((row) => row["kind"]),
      ["r"],
    );
  }),
);

native(
  "extract writes composite, range and shell types and typed tables, and the output replays",
  () =>
    server.withDatabase(async (client) => {
      await client.query(`CREATE DOMAIN small AS integer CHECK (VALUE > 0);
      CREATE TYPE pair AS (a small, b text COLLATE "C");
      CREATE TYPE pairs AS (items pair[], first pair);
      CREATE TYPE span AS RANGE (subtype = text, collation = "C", multirange_type_name = spans);
      CREATE TYPE shelly;
      CREATE TABLE people OF pair (a WITH OPTIONS DEFAULT 1 NOT NULL, PRIMARY KEY (a));
      CREATE TABLE t (id integer PRIMARY KEY, p pairs, r span)`);
      const url = (await server.cluster()).url(client.database!);
      const result = await Effect.runPromise(extractOperation(url, { managedSchemas: ["public"] }));
      const types = result.parts.find(({ name }) => name === "types")!.sql;
      assert.match(types, /CREATE TYPE public\.pair AS \(/);
      assert.match(types, /CREATE TYPE public\.span AS RANGE \(/);
      assert.match(types, /CREATE TYPE public\.shelly;/);
      assert.match(
        result.parts.find(({ name }) => name === "public.people")!.sql,
        /CREATE TABLE public\.people OF public\.pair/,
      );
      await server.withDatabase(async (replayed) => {
        await replayed.query(result.parts.map(({ sql }) => sql).join("\n"));
        assert.deepEqual(await inspectedModel(replayed), await inspectedModel(client));
      });
    }),
);
