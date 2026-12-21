// Access methods on PostgreSQL 18.7 (ADR 0073 Decisions 6.3 and 6.6, PGC-02-5): `CREATE | DROP
// ACCESS METHOD`, the method of an index, an exclusion constraint and a table, and the `rtree`
// fallback, each with the engine's SQLSTATE and message. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { downMigration, modelOf, script, upMigration } from "../workflow.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import { values } from "./expand-contract.ts";
import { diagnosticsOf, outcome } from "./function-languages.ts";
import type { NativeServer } from "./server.ts";

interface Case {
  /** Statements run before `sql`, on the engine and in the model. */
  readonly before?: string;
  /** Our diagnostic code, when the engine refuses. */
  readonly code?: string;
  /** What our message holds, when it is not the engine's. */
  readonly ours?: string;
  /** The engine's SQLSTATE and message (with its detail), when it refuses. */
  readonly refused?: readonly [string, string];
  readonly sql: string;
}

// Handlers the engine can run: the built-in ones, under names of our own.
const handlers = `
  CREATE FUNCTION ih(internal) RETURNS index_am_handler LANGUAGE internal AS 'bthandler';
  CREATE FUNCTION th(internal) RETURNS table_am_handler LANGUAGE internal AS 'heap_tableam_handler';
`;
const indexMethod = "CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER bthandler";
const tableMethod = "CREATE ACCESS METHOD tbl_am TYPE TABLE HANDLER heap_tableam_handler";
const table = "CREATE TABLE t (id integer, r int4range)";

const cases: readonly Case[] = [
  // CREATE ACCESS METHOD.
  { sql: indexMethod },
  { sql: tableMethod },
  { sql: "CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER pg_catalog.bthandler" },
  {
    code: "DuplicateAccessMethod",
    refused: ["42710", 'access method "btree" already exists'],
    sql: "CREATE ACCESS METHOD btree TYPE INDEX HANDLER bthandler",
  },
  {
    code: "DuplicateAccessMethod",
    refused: ["42710", 'access method "heap" already exists'],
    sql: "CREATE ACCESS METHOD heap TYPE TABLE HANDLER heap_tableam_handler",
  },
  {
    before: indexMethod,
    code: "DuplicateAccessMethod",
    refused: ["42710", 'access method "obj_am" already exists'],
    sql: indexMethod,
  },
  {
    code: "UndeclaredFunction",
    refused: ["42883", "function nosuch(internal) does not exist"],
    sql: "CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER nosuch",
  },
  {
    code: "IncompatibleChange",
    refused: ["42809", "function heap_tableam_handler must return type index_am_handler"],
    sql: "CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER heap_tableam_handler",
  },
  {
    code: "IncompatibleChange",
    refused: ["42809", "function bthandler must return type table_am_handler"],
    sql: "CREATE ACCESS METHOD tbl_am TYPE TABLE HANDLER bthandler",
  },
  { before: handlers, sql: "CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER ih" },
  {
    before: handlers,
    code: "IncompatibleChange",
    refused: ["42809", "function th must return type index_am_handler"],
    sql: "CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER th",
  },
  // The method of an index.
  {
    before: table,
    code: "UndeclaredIndexMethod",
    refused: ["42704", 'access method "nosuch" does not exist'],
    sql: "CREATE INDEX i ON t USING nosuch (id)",
  },
  {
    before: table,
    code: "UndeclaredIndexMethod",
    refused: ["42704", 'access method "GIST" does not exist'],
    sql: 'CREATE INDEX i ON t USING "GIST" (id)',
  },
  {
    before: `${table};${tableMethod}`,
    code: "IncompatibleChange",
    ours: 'access method "tbl_am" is not of type INDEX',
    refused: [
      "XX000",
      "index access method handler function 3 did not return an IndexAmRoutine struct",
    ],
    sql: "CREATE INDEX i ON t USING tbl_am (id)",
  },
  {
    before: `${table};${indexMethod}`,
    code: "UndeclaredOperatorClass",
    refused: [
      "42704",
      'data type integer has no default operator class for access method "obj_am"',
    ],
    sql: "CREATE INDEX i ON t USING obj_am (id)",
  },
  {
    before: `${table};${indexMethod}`,
    code: "UndeclaredOperatorClass",
    refused: [
      "42704",
      'data type integer has no default operator class for access method "obj_am"',
    ],
    sql: "CREATE TABLE e (a int, EXCLUDE USING obj_am (a WITH =))",
  },
  {
    code: "UndeclaredIndexMethod",
    refused: ["42704", 'access method "nosuch" does not exist'],
    sql: "CREATE TABLE e (a int, EXCLUDE USING nosuch (a WITH =))",
  },
  // rtree: the fallback, and a declared method of that name.
  { before: table, sql: "CREATE INDEX i ON t USING rtree (r)" },
  { sql: "CREATE TABLE e (r int4range, EXCLUDE USING rtree (r WITH &&))" },
  { before: table, sql: "ALTER TABLE t ADD CONSTRAINT x EXCLUDE USING rtree (r WITH &&)" },
  {
    before: `${table};CREATE ACCESS METHOD rtree TYPE INDEX HANDLER bthandler`,
    code: "UndeclaredOperatorClass",
    refused: ["42704", 'data type integer has no default operator class for access method "rtree"'],
    sql: "CREATE INDEX i ON t USING rtree (id)",
  },
  {
    code: "UndeclaredAccessMethod",
    refused: ["42704", 'access method "rtree" does not exist'],
    sql: "CREATE TABLE u (a int) USING rtree",
  },
  {
    before: table,
    code: "UndeclaredAccessMethod",
    refused: ["42704", 'access method "rtree" does not exist'],
    sql: "ALTER TABLE t SET ACCESS METHOD rtree",
  },
  // The method of a table.
  { before: tableMethod, sql: "CREATE TABLE u (a int) USING tbl_am" },
  { before: tableMethod, sql: "CREATE TABLE u USING tbl_am AS SELECT 1 AS a" },
  { before: tableMethod, sql: "CREATE MATERIALIZED VIEW v USING tbl_am AS SELECT 1 AS a" },
  { before: `${tableMethod};${table}`, sql: "ALTER TABLE t SET ACCESS METHOD tbl_am" },
  {
    before: `${tableMethod};CREATE MATERIALIZED VIEW v AS SELECT 1 AS a`,
    sql: "ALTER MATERIALIZED VIEW v SET ACCESS METHOD tbl_am",
  },
  {
    code: "UndeclaredAccessMethod",
    refused: ["42704", 'access method "nosuch" does not exist'],
    sql: "CREATE TABLE u (a int) USING nosuch",
  },
  {
    code: "UndeclaredAccessMethod",
    refused: ["42704", 'access method "nosuch" does not exist'],
    sql: "CREATE TABLE u USING nosuch AS SELECT 1 AS a",
  },
  {
    code: "UndeclaredAccessMethod",
    refused: ["42704", 'access method "nosuch" does not exist'],
    sql: "CREATE MATERIALIZED VIEW v USING nosuch AS SELECT 1 AS a",
  },
  {
    before: table,
    code: "UndeclaredAccessMethod",
    refused: ["42704", 'access method "nosuch" does not exist'],
    sql: "ALTER TABLE t SET ACCESS METHOD nosuch",
  },
  {
    before: "CREATE MATERIALIZED VIEW v AS SELECT 1 AS a",
    code: "UndeclaredAccessMethod",
    refused: ["42704", 'access method "nosuch" does not exist'],
    sql: "ALTER MATERIALIZED VIEW v SET ACCESS METHOD nosuch",
  },
  {
    code: "IncompatibleChange",
    refused: ["55000", 'access method "btree" is not of type TABLE'],
    sql: "CREATE TABLE u (a int) USING btree",
  },
  {
    code: "IncompatibleChange",
    refused: ["55000", 'access method "btree" is not of type TABLE'],
    sql: "CREATE TABLE u USING btree AS SELECT 1 AS a",
  },
  {
    code: "IncompatibleChange",
    refused: ["55000", 'access method "btree" is not of type TABLE'],
    sql: "CREATE MATERIALIZED VIEW v USING btree AS SELECT 1 AS a",
  },
  {
    before: table,
    code: "IncompatibleChange",
    refused: ["55000", 'access method "btree" is not of type TABLE'],
    sql: "ALTER TABLE t SET ACCESS METHOD btree",
  },
  {
    before: indexMethod,
    code: "IncompatibleChange",
    refused: ["55000", 'access method "obj_am" is not of type TABLE'],
    sql: "CREATE TABLE u (a int) USING obj_am",
  },
  // DROP ACCESS METHOD.
  { before: indexMethod, sql: "DROP ACCESS METHOD obj_am" },
  { before: indexMethod, sql: "DROP ACCESS METHOD IF EXISTS obj_am RESTRICT" },
  { sql: "DROP ACCESS METHOD IF EXISTS nosuch" },
  {
    code: "UndeclaredAccessMethod",
    refused: ["42704", 'access method "nosuch" does not exist'],
    sql: "DROP ACCESS METHOD nosuch",
  },
  {
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop access method btree because it is required by the database system",
    ],
    sql: "DROP ACCESS METHOD btree",
  },
  {
    code: "DependentObject",
    refused: [
      "2BP01",
      "cannot drop access method heap because it is required by the database system",
    ],
    sql: "DROP ACCESS METHOD IF EXISTS heap",
  },
  {
    before: `${tableMethod};CREATE TABLE u (a int) USING tbl_am`,
    code: "DependentObject",
    ours: "table public.u depends on access method tbl_am",
    refused: [
      "2BP01",
      "cannot drop access method tbl_am because other objects depend on it. table u depends on access method tbl_am",
    ],
    sql: "DROP ACCESS METHOD tbl_am",
  },
  {
    before: `${tableMethod};CREATE MATERIALIZED VIEW v USING tbl_am AS SELECT 1 AS a`,
    code: "DependentObject",
    ours: "materialized view public.v depends on access method tbl_am",
    refused: [
      "2BP01",
      "cannot drop access method tbl_am because other objects depend on it. materialized view v depends on access method tbl_am",
    ],
    sql: "DROP ACCESS METHOD tbl_am RESTRICT",
  },
  {
    before: `${tableMethod};CREATE TABLE u (a int) USING tbl_am;CREATE MATERIALIZED VIEW v USING tbl_am AS SELECT 1 AS a`,
    sql: "DROP ACCESS METHOD tbl_am CASCADE",
  },
];

/** The access method of the index `name`, as `pg_am` stores it. */
const indexMethodOf = async (
  client: Parameters<Parameters<NativeServer["withDatabase"]>[0]>[0],
  name: string,
): Promise<unknown> =>
  (
    await values(
      client,
      `SELECT amname FROM pg_class JOIN pg_am ON pg_am.oid = relam WHERE relname = '${name}'`,
    )
  )[0]?.[0];

export const accessMethodTests = (native: Native, server: NativeServer): void => {
  accessMethodMigrationTests(native, server);
  native("access methods: acceptance and messages match the engine", async () => {
    for (const item of cases) {
      const before = item.before === undefined ? "" : `${item.before};`;
      await server.withDatabase(async (client) => {
        if (before !== "") {
          await client.query(before);
        }
        const engine = await outcome(client, item.sql);
        const ours = diagnosticsOf(`${before}${item.sql}`);
        if (item.refused === undefined) {
          assert.equal(engine, undefined, `engine accepts ${item.sql}`);
          assert.deepEqual(ours.refusals, [], `model accepts ${item.sql}`);
          return;
        }
        assert.deepEqual(
          engine && [engine.code, engine.text],
          item.refused,
          `engine refuses ${item.sql}`,
        );
        const [first] = ours.refusals;
        assert.ok(first !== undefined, `model refuses ${item.sql}`);
        assert.equal(first[0], item.code, item.sql);
        assert.ok(first[1]!.includes(item.ours ?? item.refused[1]), `${item.sql}: ${first[1]}`);
      });
    }
  });

  native("USING rtree builds a gist index, for CREATE INDEX and EXCLUDE", async () => {
    await server.withDatabase(async (client) => {
      await client.query(`${table}; CREATE INDEX i ON t USING rtree (r)`);
      assert.equal(await indexMethodOf(client, "i"), "gist");
      await client.query(
        "CREATE TABLE e (r int4range, CONSTRAINT x EXCLUDE USING rtree (r WITH &&))",
      );
      assert.equal(await indexMethodOf(client, "x"), "gist");
      await client.query("ALTER TABLE t ADD CONSTRAINT y EXCLUDE USING rtree (r WITH &&)");
      assert.equal(await indexMethodOf(client, "y"), "gist");
    });
  });
};

const recreateBefore = `
  CREATE FUNCTION am_handler1(internal) RETURNS table_am_handler LANGUAGE internal AS 'heap_tableam_handler';
  CREATE ACCESS METHOD my_table TYPE TABLE HANDLER am_handler1;
  CREATE TABLE kept (id integer) USING my_table;
  CREATE TABLE leaves (id integer) USING my_table;
  CREATE TABLE joins (id integer);
  CREATE MATERIALIZED VIEW kept_view USING my_table AS SELECT 1 AS id;`;
const recreateAfter = `
  CREATE FUNCTION am_handler1(internal) RETURNS table_am_handler LANGUAGE internal AS 'heap_tableam_handler';
  CREATE FUNCTION am_handler2(internal) RETURNS table_am_handler LANGUAGE internal AS 'heap_tableam_handler';
  CREATE ACCESS METHOD my_table TYPE TABLE HANDLER am_handler2;
  CREATE TABLE kept (id integer) USING my_table;
  CREATE TABLE leaves (id integer);
  CREATE TABLE joins (id integer) USING my_table;
  CREATE TABLE added (id integer) USING my_table;
  CREATE MATERIALIZED VIEW kept_view USING my_table AS SELECT 1 AS id;`;

/** The migration script from the model of `before` to that of `after`, or of its inverse. */
const scriptOf = (before: string, after: string, down = false): string => {
  const [b, a] = [modelOf(before), modelOf(after)];
  const up = upMigration(b, a);
  assert.ok(typeof up !== "string");
  const migration = down ? downMigration(up) : up;
  assert.ok(typeof migration !== "string");
  return Effect.runSync(down ? script(migration, a, b) : script(migration, b, a));
};

/** The catalog of a database set up with `sql` alone. */
const catalogOf = (server: NativeServer, sql: string) =>
  server.withDatabase(async (client) => {
    await client.query(sql);
    return catalogSnapshot(client);
  });

export const accessMethodMigrationTests = (native: Native, server: NativeServer): void => {
  native(
    "a table method whose handler changes is recreated through heap and keeps its rows",
    async () => {
      const up = scriptOf(recreateBefore, recreateAfter);
      assert.match(
        up,
        /SET ACCESS METHOD heap;[\s\S]*DROP ACCESS METHOD my_table;[\s\S]*CREATE ACCESS METHOD/,
      );
      await server.withDatabase(async (client) => {
        await client.query(recreateBefore);
        await client.query(
          "INSERT INTO kept VALUES (1), (2); INSERT INTO leaves VALUES (3); INSERT INTO joins VALUES (4); REFRESH MATERIALIZED VIEW kept_view",
        );
        await client.query(up);
        const rows = async (name: string) =>
          (await client.query(`SELECT id FROM ${name} ORDER BY id`)).rows.map(({ id }) => id);
        assert.deepEqual(await rows("kept"), [1, 2]);
        assert.deepEqual(await rows("leaves"), [3]);
        assert.deepEqual(await rows("joins"), [4]);
        assert.deepEqual(await rows("kept_view"), [1]);
        assert.deepEqual(await catalogSnapshot(client), await catalogOf(server, recreateAfter));
        // Back: the rows are kept again.
        await client.query(scriptOf(recreateBefore, recreateAfter, true));
        assert.deepEqual(await rows("kept"), [1, 2]);
        assert.deepEqual(await catalogSnapshot(client), await catalogOf(server, recreateBefore));
      });
    },
  );

  native("methods are created and dropped, and the pg_am rows match", async () => {
    const before = "CREATE TABLE t (a integer)";
    const after = `${before};
      CREATE ACCESS METHOD my_index TYPE INDEX HANDLER bthandler;
      CREATE ACCESS METHOD my_table TYPE TABLE HANDLER heap_tableam_handler;
      CREATE TABLE u (b integer) USING my_table`;
    await server.withDatabase(async (client) => {
      await client.query(before);
      await client.query(scriptOf(before, after));
      assert.deepEqual(await catalogSnapshot(client), await catalogOf(server, after));
      assert.equal((await catalogSnapshot(client)).accessMethods.length, 2);
      await client.query(scriptOf(before, after, true));
      assert.deepEqual(await catalogSnapshot(client), await catalogOf(server, before));
      assert.deepEqual((await catalogSnapshot(client)).accessMethods, []);
    });
  });
};
