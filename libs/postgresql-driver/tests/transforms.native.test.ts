// Transforms in the driver (ADR 0073 Decisions 2.1, 6.4, 6.7 and 6.9, PGC-02-9): `inspectDatabase`
// reads the `pg_transform` rows that are not extension members and each function's `protrftypes`
// as replay records them, the fingerprint covers both, a migration creates, replaces and drops a
// transform in its transaction, and `extract` writes them back, a cycle through transforms staged.
// The environment variables of `native.test.ts` apply.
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

// Functions the engine can run under names of our own: built-in bodies, stable.
const fn = (name: string, result: string) =>
  `CREATE FUNCTION ${name}(internal) RETURNS ${result} LANGUAGE internal STABLE AS 'int4abs'`;
const from = fn("fa", "internal");
const to = fn("tb", "integer");
const transform = `CREATE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION fa(internal), TO SQL WITH FUNCTION tb(internal))`;
const routine = (types: string) =>
  `CREATE FUNCTION r() RETURNS integer LANGUAGE plpgsql TRANSFORM FOR TYPE ${types} AS 'begin return 1; end'`;
// The staged script that builds a function on a cycle through a transform.
const cycle = `${from}; CREATE TRANSFORM FOR integer LANGUAGE internal (FROM SQL WITH FUNCTION fa(internal));
  CREATE OR REPLACE FUNCTION fa(internal) RETURNS internal LANGUAGE internal STABLE TRANSFORM FOR TYPE integer AS 'int4abs'`;

const cases: readonly (readonly [name: string, sql: string])[] = [
  [
    "a transform with one function",
    `${from}; CREATE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION fa(internal))`,
  ],
  ["a transform with both functions", `${from}; ${to}; ${transform}`],
  [
    "a routine that names a transform, a type twice",
    `${from}; ${to}; ${transform}; ${routine("integer, FOR TYPE integer")}`,
  ],
  [
    "an array type, resolved to its element",
    `${from}; ${to}; ${transform}; ${routine("integer[]")}`,
  ],
  ["a function on a cycle through a transform", cycle],
];

for (const [name, sql] of cases) {
  native(`inspect reads like replay: ${name}`, () =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      const read = await inspectedModel(client);
      const replayed = await Effect.runPromise(canonicalDatabaseSchema(await replayedModel(sql)));
      assert.ok((read.transforms ?? []).length > 0);
      assert.deepEqual(read.transforms, replayed.transforms);
      assert.deepEqual(read.functions, replayed.functions);
      const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
      assert.deepEqual(diff.changes, []);
    }),
  );
}

native("a database without transforms has none in its model", () =>
  server.withDatabase(async (client) => {
    const read = await inspectedModel(client);
    assert.equal(read.transforms, undefined);
  }),
);

const fingerprintOf = async (client: pg.Client) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
  await client.query("COMMIT");
  return fingerprint;
};

native("the fingerprint covers the functions of a transform and the types of a routine", () =>
  server.withDatabase(async (client) => {
    await client.query(`${from}; ${to}; ${transform}; ${routine("integer, FOR TYPE integer")}`);
    const first = await fingerprintOf(client);
    assert.deepEqual(first.transforms, [
      { fromSql: "public.fa", language: "plpgsql", toSql: "public.tb", type: "integer" },
    ]);
    assert.equal(
      first.functions.find(({ name }) => name === "r")?.["transforms"],
      "integer,integer",
    );
    await client.query(
      "CREATE OR REPLACE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION fa(internal))",
    );
    const second = await fingerprintOf(client);
    assert.deepEqual(second.transforms, [
      { fromSql: "public.fa", language: "plpgsql", toSql: null, type: "integer" },
    ]);
  }),
);

native("apply creates, replaces and drops a transform and compares the catalog rows", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const rows = async () =>
      (
        await client.query(
          `SELECT tr.trftype::regtype::text AS type, l.lanname AS language,
             tr.trffromsql::regproc::text AS "fromSql", tr.trftosql::regproc::text AS "toSql"
           FROM pg_transform tr JOIN pg_language l ON l.oid = tr.trflang ORDER BY 1, 2`,
        )
      ).rows;
    const create = [
      from,
      to,
      "CREATE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION fa(internal))",
      routine("integer"),
    ];
    await Effect.runPromise(
      applyMigrations(url, [source(1, ...create)], await replayedModel(create.join(";\n")), verify),
    );
    assert.deepEqual(await rows(), [
      { fromSql: "fa", language: "plpgsql", toSql: "-", type: "integer" },
    ]);
    const proc = await client.query(
      "SELECT protrftypes::regtype[]::text AS types FROM pg_proc WHERE proname = 'r'",
    );
    assert.deepEqual(proc.rows, [{ types: "{integer}" }]);
    const replace =
      "CREATE OR REPLACE TRANSFORM FOR integer LANGUAGE plpgsql (FROM SQL WITH FUNCTION fa(internal), TO SQL WITH FUNCTION tb(internal))";
    const replaced = [...create, replace];
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...create), source(2, replace)],
        await replayedModel(replaced.join(";\n")),
        verify,
      ),
    );
    assert.deepEqual(await rows(), [
      { fromSql: "fa", language: "plpgsql", toSql: "tb", type: "integer" },
    ]);
    const drops = ["DROP FUNCTION r()", "DROP TRANSFORM FOR integer LANGUAGE plpgsql"];
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...create), source(2, replace), source(3, ...drops)],
        await replayedModel([...replaced, ...drops].join(";\n")),
        verify,
      ),
    );
    assert.deepEqual(await rows(), []);
  }),
);

native("extract writes a transform after its function and stages a cycle", () =>
  server.withDatabase(async (client) => {
    await client.query(`${from}; ${to}; ${transform}; ${routine("integer")}`);
    const url = (await server.cluster()).url(client.database!);
    const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
    assert.deepEqual(result.omitted, []);
    const written = result.parts.map((part) => part.sql).join("\n");
    assert.ok(written.indexOf("FUNCTION public.fa") < written.indexOf("CREATE TRANSFORM"));
    assert.ok(written.indexOf("CREATE TRANSFORM") < written.indexOf("FUNCTION public.r"));
    await server.withDatabase(async (empty) => {
      await applyExtracted((await server.cluster()).url(empty.database!), result.parts);
      const { rows } = await empty.query("SELECT count(*)::int AS n FROM pg_transform");
      assert.deepEqual(rows, [{ n: 1 }]);
    });
  }),
);

native("extract writes the replace of a cycle right after the last transform it names", () =>
  server.withDatabase(async (client) => {
    await client.query(cycle);
    const url = (await server.cluster()).url(client.database!);
    const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
    assert.deepEqual(result.omitted, []);
    const written = result.parts.map((part) => part.sql).join("\n");
    assert.equal((written.match(/CREATE OR REPLACE FUNCTION/g) ?? []).length, 1);
    assert.ok(
      written.indexOf("CREATE FUNCTION public.fa") < written.indexOf("CREATE TRANSFORM") &&
        written.indexOf("CREATE TRANSFORM") < written.indexOf("CREATE OR REPLACE FUNCTION"),
    );
    await server.withDatabase(async (empty) => {
      await applyExtracted((await server.cluster()).url(empty.database!), result.parts);
      const rows = await empty.query(
        "SELECT protrftypes::regtype[]::text AS types FROM pg_proc WHERE proname = 'fa'",
      );
      assert.deepEqual(rows.rows, [{ types: "{integer}" }]);
    });
  }),
);
