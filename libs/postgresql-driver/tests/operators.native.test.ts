// Operators in the driver (ADR 0073 Decisions 2.1, 3.1 and 3.2, PGC-03-7): `inspectDatabase` reads
// the `pg_operator` rows of managed schemas that are not extension members, shells included, as
// replay records them, the fingerprint covers them, a migration creates, changes and drops
// operators in its transaction (the script allowlist takes `OPERATOR`, not `OPERATOR CLASS`), and
// `extract` writes them back after their function. The environment variables of `native.test.ts`
// apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases, diffStructures } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { canonicalDatabaseSchema, dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import { setUpTransaction } from "../src/connection.ts";
import { applyMigrations, extract, inspectDatabase } from "../src/index.ts";
import { listUserNamespaces } from "../src/inspect.ts";
import { applyExtracted } from "./first-migration.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const inspectedModel = async (client: pg.Client) => {
  await client.query("BEGIN");
  await Effect.runPromise(setUpTransaction(client));
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const read = await inspectDatabase(client, scope).pipe(Effect.runPromise);
  await client.query("COMMIT");
  return read;
};

const replayedModel = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

const source = (id: number, ...statements: readonly string[]): MigrationSource =>
  migrationSource({
    down: { reason: "Fixture has no rollback SQL." },
    id,
    up: ["BEGIN", ...statements, "COMMIT"].map((statement) => `${statement};\n`).join(""),
  });

const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(
          new Error(`Database schema differs (${stage}): ${JSON.stringify(diff.changes)}`),
        )
      : Effect.void,
  );

const functions = `
  CREATE FUNCTION eq(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 = $2';
  CREATE FUNCTION ne(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 <> $2';
  CREATE FUNCTION neg(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT -$1'`;
const equal =
  "CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq, NEGATOR = !==, RESTRICT = eqsel, JOIN = eqjoinsel, HASHES, MERGES)";
const notEqual =
  "CREATE OPERATOR !== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = ne, NEGATOR = ===)";

const cases: readonly (readonly [name: string, sql: string])[] = [
  ["linked operators with every key", `${functions}; ${equal}; ${notEqual}`],
  [
    "a prefix operator in a schema",
    "CREATE SCHEMA s; CREATE FUNCTION s.neg(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT -$1'; CREATE OPERATOR s.@@@ (RIGHTARG = integer, FUNCTION = s.neg)",
  ],
  ["a shell made by a link", `${functions}; ${equal}`],
];

for (const [name, sql] of cases) {
  native(`inspect reads like replay: ${name}`, () =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      const read = await inspectedModel(client);
      const replayed = await Effect.runPromise(canonicalDatabaseSchema(await replayedModel(sql)));
      assert.ok((read.operators ?? []).length > 0);
      assert.deepEqual(read.operators, replayed.operators);
      const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
      assert.deepEqual(diff.changes, []);
    }),
  );
}

native("a database without operators has none in its model", () =>
  server.withDatabase(async (client) => {
    assert.equal((await inspectedModel(client)).operators, undefined);
  }),
);

const fingerprintOf = async (client: pg.Client) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
  await client.query("COMMIT");
  return fingerprint;
};

native("the fingerprint covers the operands, links, estimators, flags, shells and the owner", () =>
  server.withDatabase(async (client) => {
    await client.query(`${functions}; ${equal}`);
    const first = await fingerprintOf(client);
    assert.deepEqual(first.operators, [
      {
        commutator: null,
        function: null,
        hashes: false,
        join: null,
        left: "integer",
        merges: false,
        name: "!==",
        negator: "public.===",
        restrict: null,
        right: "integer",
        role: null,
        schema: "public",
      },
      {
        commutator: null,
        function: "public.eq",
        hashes: true,
        join: "pg_catalog.eqjoinsel",
        left: "integer",
        merges: true,
        name: "===",
        negator: "public.!==",
        restrict: "pg_catalog.eqsel",
        right: "integer",
        role: null,
        schema: "public",
      },
    ]);
    await client.query("ALTER OPERATOR === (integer, integer) OWNER TO pg_read_all_data");
    assert.equal((await fingerprintOf(client)).operators[1]?.["role"], "pg_read_all_data");
  }),
);

native("apply creates, alters and drops operators and compares the catalog rows", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const rows = async () =>
      (
        await client.query(
          `SELECT oprname AS name, oprcode::oid::regproc::text AS function,
             oprrest::oid::regproc::text AS restrict, oprcanhash AS hashes
           FROM pg_operator WHERE oprnamespace = 'public'::regnamespace ORDER BY 1`,
        )
      ).rows;
    const first = [
      ...functions.split(";").map((item) => item.trim()),
      "CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq)",
    ];
    await Effect.runPromise(
      applyMigrations(url, [source(1, ...first)], await replayedModel(first.join(";\n")), verify),
    );
    assert.deepEqual(await rows(), [{ function: "eq", hashes: false, name: "===", restrict: "-" }]);
    const change = [
      "ALTER OPERATOR === (integer, integer) SET (RESTRICT = eqsel, JOIN = eqjoinsel, HASHES)",
      "ALTER OPERATOR === (integer, integer) OWNER TO pg_read_all_data",
      "CREATE OPERATOR @@@ (RIGHTARG = integer, FUNCTION = neg)",
    ];
    const second = [
      ...first.slice(0, 3),
      "CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq, RESTRICT = eqsel, JOIN = eqjoinsel, HASHES)",
      change[2]!,
    ];
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...first), source(2, ...change)],
        await replayedModel(second.join(";\n")),
        verify,
      ),
    );
    assert.deepEqual(await rows(), [
      { function: "eq", hashes: true, name: "===", restrict: "eqsel" },
      { function: "neg", hashes: false, name: "@@@", restrict: "-" },
    ]);
    const drops = ["DROP OPERATOR @@@ (NONE, integer)", "DROP OPERATOR === (integer, integer)"];
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...first), source(2, ...change), source(3, ...drops)],
        await replayedModel(first.slice(0, 3).join(";\n")),
        verify,
      ),
    );
    assert.deepEqual(await rows(), []);
  }),
);

native("the script allowlist refuses OPERATOR CLASS and OPERATOR FAMILY", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    for (const statement of [
      "CREATE OPERATOR FAMILY f USING btree",
      "DROP OPERATOR FAMILY f USING btree",
    ]) {
      const outcome = await Effect.runPromise(
        Effect.result(
          applyMigrations(url, [source(1, statement)], await replayedModel(""), verify),
        ),
      );
      assert.equal(outcome._tag, "Failure");
    }
  }),
);

native("extract writes operators after their function and applies on an empty database", () =>
  server.withDatabase(async (client) => {
    await client.query(
      `${functions}; ${equal}; ${notEqual}; ALTER OPERATOR === (integer, integer) OWNER TO pg_read_all_data`,
    );
    const url = (await server.cluster()).url(client.database!);
    const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
    assert.deepEqual(result.omitted, []);
    const written = result.parts.map((part) => part.sql).join("\n");
    assert.ok(written.indexOf("FUNCTION public.eq") < written.indexOf("CREATE OPERATOR"));
    await server.withDatabase(async (empty) => {
      await applyExtracted((await server.cluster()).url(empty.database!), result.parts);
      const { rows } = await empty.query(
        "SELECT count(*)::int AS n FROM pg_operator WHERE oid >= 16384",
      );
      assert.deepEqual(rows, [{ n: 2 }]);
    });
  }),
);
