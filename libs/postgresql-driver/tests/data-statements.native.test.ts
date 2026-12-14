// Data statements run inside a migration's transaction and are refused after COMMIT (ADR 0046
// Decision 2.1, DMG-03-3). The environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import type { DatabaseSchema } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { applyMigrations } from "../src/index.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const structure = `CREATE TABLE public.t (a integer PRIMARY KEY, b integer DEFAULT 7);
CREATE TABLE public.u (a integer, b integer);
CREATE TABLE public.gone (a integer);`;

const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (items) => dialect.toDatabaseSchema(items)));

const accept = () => Effect.void;

const migration = (...statements: readonly string[]) =>
  migrationSource({
    down: { reason: "test" },
    id: 1,
    up: ["BEGIN;", structure, ...statements, "COMMIT;", ""].join("\n"),
  });

const run = (target: string, files: ReturnType<typeof migration>[]) =>
  Effect.runPromise(applyMigrations(target, files, modelOf(structure), accept));

native("every data statement form runs inside a migration", async () => {
  await server.withDatabase(async (client) => {
    const target = (await server.cluster()).url(client.database!);
    const result = await run(target, [
      migration(
        "INSERT INTO public.t VALUES (1, 10), (2, DEFAULT), (3, 30);",
        "INSERT INTO public.t (a) SELECT a + 10 FROM public.t;",
        "INSERT INTO public.u DEFAULT VALUES;",
        "INSERT INTO public.t VALUES (1, 99) ON CONFLICT (a) DO NOTHING;",
        "INSERT INTO public.t VALUES (2, 50) ON CONFLICT (a) DO UPDATE SET b = excluded.b WHERE t.b < 100;",
        "INSERT INTO public.u (a, b) VALUES (1, 0), (2, 0);",
        "UPDATE ONLY public.t AS x SET b = x.b + y.b FROM public.u AS y WHERE x.a = y.a;",
        "DELETE FROM ONLY public.t AS x USING public.u AS y WHERE x.a = y.a + 10;",
        "INSERT INTO public.gone VALUES (1);",
        "TRUNCATE TABLE public.gone;",
      ),
    ]);
    assert.deepEqual(result, { appliedIds: [1], lastAppliedId: 1 });
    const rows = await client.query("SELECT a, b FROM public.t ORDER BY a");
    // The UPDATE adds u.b (0) to 1 and 2; the DELETE removes 11 and 12 (u.a + 10) and keeps 13,
    // whose b took the column DEFAULT.
    assert.deepEqual(rows.rows, [
      { a: 1, b: 10 },
      { a: 2, b: 50 },
      { a: 3, b: 30 },
      { a: 13, b: 7 },
    ]);
    assert.equal((await client.query("SELECT count(*)::int AS n FROM public.gone")).rows[0]?.n, 0);
    assert.equal((await client.query("SELECT count(*)::int AS n FROM public.u")).rows[0]?.n, 3);
  });
});

const queueStructure = `CREATE TABLE public.target (id integer PRIMARY KEY, v integer);
CREATE TABLE public.source (id integer PRIMARY KEY, v integer);
CREATE TABLE public.archive (id integer PRIMARY KEY);`;

native(
  "MERGE delete, INSERT RETURNING, data-modifying WITH and SELECT INTO run through apply",
  async () => {
    await server.withDatabase(async (client) => {
      const target = (await server.cluster()).url(client.database!);
      const file = migrationSource({
        down: { reason: "test" },
        id: 1,
        up: [
          "BEGIN;",
          queueStructure,
          "INSERT INTO public.target VALUES (1, 10), (2, 20), (3, 30);",
          "INSERT INTO public.source VALUES (2, 0), (4, 40);",
          "MERGE INTO public.target AS t USING public.source AS s ON t.id = s.id WHEN MATCHED THEN DELETE WHEN NOT MATCHED THEN INSERT (id, v) VALUES (s.id, s.v);",
          "INSERT INTO public.target (id, v) VALUES (5, 50) RETURNING id;",
          "WITH d AS (DELETE FROM public.target WHERE v < 20 RETURNING id) INSERT INTO public.archive SELECT id FROM d;",
          "SELECT id, v INTO public.copy FROM public.target ORDER BY id;",
          "COMMIT;",
          "",
        ].join("\n"),
      });
      // `SELECT … INTO` creates `public.copy`; the expected schema is its CREATE TABLE equivalent.
      const schema = modelOf(
        `${queueStructure}\nCREATE TABLE public.copy (id integer, v integer);`,
      );
      const result = await Effect.runPromise(applyMigrations(target, [file], schema, accept));
      assert.deepEqual(result, { appliedIds: [1], lastAppliedId: 1 });
      // Seeds 1, 2, 3 and source 2, 4: MERGE deletes 2 and inserts 4; the insert adds 5; the WITH
      // deletes 1 (v < 20) into archive; SELECT INTO copies the remaining 3, 4, 5.
      const rows = (sql: string) => client.query(sql).then((r) => r.rows);
      assert.deepEqual(await rows("SELECT id, v FROM public.target ORDER BY id"), [
        { id: 3, v: 30 },
        { id: 4, v: 40 },
        { id: 5, v: 50 },
      ]);
      assert.deepEqual(await rows("SELECT id FROM public.archive ORDER BY id"), [{ id: 1 }]);
      assert.deepEqual(await rows("SELECT id, v FROM public.copy ORDER BY id"), [
        { id: 3, v: 30 },
        { id: 4, v: 40 },
        { id: 5, v: 50 },
      ]);
    });
  },
);

native("a temporary table is created, filled and dropped inside a migration", async () => {
  await server.withDatabase(async (client) => {
    const target = (await server.cluster()).url(client.database!);
    const result = await run(target, [
      migration(
        "CREATE TEMP TABLE scratch (a int);",
        "INSERT INTO scratch VALUES (1);",
        "DROP TABLE scratch;",
      ),
    ]);
    assert.deepEqual(result, { appliedIds: [1], lastAppliedId: 1 });
  });
});

native("a migration that leaves a temporary table behind is refused", async () => {
  await server.withDatabase(async (client) => {
    const target = (await server.cluster()).url(client.database!);
    await assert.rejects(
      run(target, [migration("CREATE TEMP TABLE scratch (a int);")]),
      /Migration left temporary schema objects behind/,
    );
  });
});

native("a data statement after COMMIT is refused", async () => {
  await server.withDatabase(async (client) => {
    const target = (await server.cluster()).url(client.database!);
    for (const statement of [
      "INSERT INTO public.t VALUES (1, 1)",
      "UPDATE public.t SET b = 1",
      "DELETE FROM public.t",
      "TRUNCATE public.t",
    ]) {
      const file = migrationSource({
        down: { reason: "test" },
        id: 1,
        up: `BEGIN;\n${structure}\nCOMMIT;\n${statement};\n`,
      });
      await assert.rejects(run(target, [file]), /not allowed after COMMIT/, statement);
    }
  });
});
