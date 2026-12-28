// Probe behind the PostgreSQL down tail re-creation of ADR 0047 Decision 6 (DMG-10-9): the column
// order introspection reads back once temporary columns left holes in `attnum`. The other probes
// are in `libs/postgresql/tests/native/tail-recreation.ts`. The environment variables of
// `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { inspectDatabase } from "../src/inspect.ts";
import { wholeObjects } from "./whole-scope.ts";

const server = nativeServer();

const parent = `CREATE TABLE t (a integer, b integer, c text DEFAULT 'x', d integer);
  INSERT INTO t VALUES (1, 2, 'y', 4)`;

const inspect = (client: pg.Client) =>
  Effect.runPromise(inspectDatabase(client, wholeObjects(["public"])));

test("introspection reads re-created columns in the parent's order", { skip: server.skip }, () =>
  server.withDatabase(async (client) => {
    await client.query(parent);
    const expected = await inspect(client);
    // Up: `b` is retyped and declared last.
    await client.query(`
      BEGIN;
      ALTER TABLE t RENAME COLUMN b TO __uncutsql_old_b;
      ALTER TABLE t ADD COLUMN b text;
      UPDATE t SET b = __uncutsql_old_b::text;
      ALTER TABLE t DROP COLUMN __uncutsql_old_b;
      COMMIT;
    `);
    // Down: the tail from `b` is re-created in the parent's order, `b` with its parent type.
    await client.query(`
      BEGIN;
      ALTER TABLE t RENAME COLUMN b TO __uncutsql_old_b;
      ALTER TABLE t RENAME COLUMN c TO __uncutsql_old_c;
      ALTER TABLE t RENAME COLUMN d TO __uncutsql_old_d;
      ALTER TABLE t ADD COLUMN b integer;
      UPDATE t SET b = __uncutsql_old_b::integer;
      ALTER TABLE t ADD COLUMN c text GENERATED ALWAYS AS (__uncutsql_old_c) STORED;
      ALTER TABLE t ALTER COLUMN c DROP EXPRESSION;
      ALTER TABLE t ALTER COLUMN c SET DEFAULT 'x';
      ALTER TABLE t ADD COLUMN d integer GENERATED ALWAYS AS (__uncutsql_old_d) STORED;
      ALTER TABLE t ALTER COLUMN d DROP EXPRESSION;
      ALTER TABLE t DROP COLUMN __uncutsql_old_b;
      ALTER TABLE t DROP COLUMN __uncutsql_old_c;
      ALTER TABLE t DROP COLUMN __uncutsql_old_d;
      COMMIT;
    `);
    const restored = await inspect(client);
    assert.deepEqual(
      restored.tables[0]?.columns.map(({ name }) => name),
      ["a", "b", "c", "d"],
    );
    assert.deepEqual(restored, expected);
    const rows = await client.query({ rowMode: "array", text: "SELECT * FROM t" });
    assert.deepEqual(rows.rows, [[1, 2, "y", 4]]);
  }),
);
