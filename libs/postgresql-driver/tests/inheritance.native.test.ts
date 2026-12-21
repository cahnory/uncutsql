// Table inheritance in the driver (ADR 0056 Decisions 4.1 and 4.6, PGT-07-6): `inspectDatabase`
// reads `pg_inherits`, `attislocal` / `attinhcount` and `conislocal` / `coninhcount` into the model
// the replay of the same SQL builds (partitions: partitions.native.test.ts); a baseline reads each table with
// `ONLY`. The environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { diffStructures } from "@uncutsql/core";
import { canonicalDatabaseSchema, dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { readData } from "../src/compact.ts";
import { setUpTransaction } from "../src/connection.ts";
import { inTransaction } from "../src/execution.ts";
import { extract as extractOperation, inspectDatabase } from "../src/index.ts";
import { wholeObjects, wholeScope } from "./whole-scope.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const cases: readonly (readonly [name: string, sql: string])[] = [
  [
    "multiple inheritance with a merged column",
    `CREATE TABLE p (a integer NOT NULL DEFAULT 1, b text CHECK (b <> ''));
     CREATE TABLE q (a integer DEFAULT 1, z integer CONSTRAINT zpos CHECK (z > 0));
     CREATE TABLE c (a integer, x integer NOT NULL) INHERITS (p, q)`,
  ],
  [
    "parents in another order",
    `CREATE TABLE p (a integer, b integer); CREATE TABLE q (a integer, z integer);
     CREATE TABLE c () INHERITS (q, p)`,
  ],
  [
    "several levels and a diamond",
    `CREATE TABLE p (a integer CHECK (a > 0), b integer NOT NULL);
     CREATE TABLE c1 (x integer) INHERITS (p); CREATE TABLE c2 () INHERITS (p);
     CREATE TABLE d (y integer) INHERITS (c1, c2)`,
  ],
  [
    "a child that declares the inherited column and its NOT NULL",
    `CREATE TABLE p (a integer NOT NULL, CONSTRAINT ck CHECK (a > 0));
     CREATE TABLE c (a integer NOT NULL, CONSTRAINT ck CHECK (a > 0)) INHERITS (p)`,
  ],
  [
    "after INHERIT",
    `CREATE TABLE p (a integer NOT NULL, CONSTRAINT ck CHECK (a > 0));
     CREATE TABLE c (a integer NOT NULL, b integer, CONSTRAINT ck CHECK (a > 0));
     ALTER TABLE c INHERIT p`,
  ],
  [
    "after NO INHERIT",
    `CREATE TABLE p (a integer NOT NULL, CONSTRAINT ck CHECK (a > 0));
     CREATE TABLE q (a integer, b integer);
     CREATE TABLE c () INHERITS (p, q);
     ALTER TABLE c NO INHERIT p`,
  ],
  [
    "a column and a check added to a parent",
    `CREATE TABLE p (a integer, b integer);
     CREATE TABLE c () INHERITS (p);
     ALTER TABLE p ADD COLUMN d integer NOT NULL, ADD CONSTRAINT dpos CHECK (d > 0)`,
  ],
];

for (const [name, sql] of cases) {
  native(`inspect reads inheritance: ${name}`, () =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      await client.query("BEGIN");
      await Effect.runPromise(setUpTransaction(client));
      const scope = await wholeScope(client);
      const read = await Effect.runPromise(
        Effect.flatMap(inspectDatabase(client, scope), canonicalDatabaseSchema),
      );
      await client.query("COMMIT");
      const replayed = await Effect.runPromise(
        Effect.flatMap(
          Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema),
          canonicalDatabaseSchema,
        ),
      );
      const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
      assert.deepEqual(diff.changes, []);
      const parents = (model: typeof read) =>
        model.tables.map((table) => [table.name, table.options?.["postgresql:inherits"]]);
      assert.deepEqual(parents(read), parents(replayed));
      const entries = (model: typeof read) =>
        model.tables.map((table) =>
          table.columns.map((column) =>
            column.constraints.filter((item) => item.kind === "Inherited"),
          ),
        );
      assert.deepEqual(entries(read), entries(replayed));
    }),
  );
}

native("row reads of a baseline use ONLY: a parent does not read its children's rows", () =>
  server.withDatabase(async (client) => {
    await client.query(`CREATE TABLE p (a integer NOT NULL, b text);
      CREATE TABLE c (x integer) INHERITS (p);
      INSERT INTO p VALUES (1, 'parent');
      INSERT INTO c VALUES (2, 'child', 7)`);
    const data = await Effect.runPromise(inTransaction(client, () => readData(client, ["public"])));
    const rows = Object.fromEntries(data.tables.map((table) => [table.name, table.rows]));
    assert.deepEqual(rows, { "public.c": "1", "public.p": "1" });
    assert.equal((await client.query("SELECT count(*)::int AS n FROM p")).rows[0].n, 2);
  }),
);

/** Parents and children whose names load in the opposite order of their dependency. */
const family = `CREATE TABLE zp (a integer NOT NULL, b text);
  CREATE TABLE ya (c integer) INHERITS (zp);
  CREATE TABLE xa () INHERITS (ya);
  CREATE TABLE wq (d integer);
  CREATE TABLE vm (e integer) INHERITS (wq, zp);
  INSERT INTO zp VALUES (1, 'parent');
  INSERT INTO ya VALUES (2, 'child', 7);
  INSERT INTO xa VALUES (3, 'grandchild', 8);
  INSERT INTO wq VALUES (4);
  INSERT INTO vm VALUES (5, 6, 'multiple', 9)`;

const inspected = (client: pg.Client) =>
  inTransaction(client, () => inspectDatabase(client, wholeObjects(["public"]))).pipe(
    Effect.runPromise,
  );

// The baseline of a database with inheritance waits for `generate` (PGT-07-7); `extract` does not.
native("extract writes each child in its own part, and it replays", () =>
  server.withDatabase(async (client) => {
    await client.query(family);
    // `xa` inherits from `ya`, which inherits from `zp`; both sort before their parents.
    await client.query("CREATE TABLE aa () INHERITS (xa)");
    const url = (await server.cluster()).url(client.database!);
    const result = await Effect.runPromise(extractOperation(url, { managedSchemas: ["public"] }));
    const paths = result.parts.map(({ path }) => path!.join("/"));
    assert.deepEqual(paths.toSorted(), [
      "6-tables/public/aa",
      "6-tables/public/vm",
      "6-tables/public/wq",
      "6-tables/public/xa",
      "6-tables/public/ya",
      "6-tables/public/zp",
    ]);
    for (const [before, after] of [
      ["zp", "ya"],
      ["ya", "xa"],
      ["xa", "aa"],
      ["wq", "vm"],
      ["zp", "vm"],
    ] as const) {
      assert.ok(
        paths.indexOf(`6-tables/public/${before}`) < paths.indexOf(`6-tables/public/${after}`),
        after,
      );
    }
    await server.withDatabase(async (replayed) => {
      // The single file: the parts joined in `parts` order, which every directory reader computes.
      await replayed.query(result.parts.map(({ sql }) => sql).join("\n"));
      assert.deepEqual(await inspected(replayed), await inspected(client));
    });
  }),
);
