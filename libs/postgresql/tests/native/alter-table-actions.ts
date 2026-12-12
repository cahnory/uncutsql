// Several `ALTER TABLE` actions (ADR 0056 Decision 7): the pass order and the all-or-none outcome
// compared with PostgreSQL's. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const base = "CREATE TABLE t (a integer, b integer);";

const replay = (sql: string) =>
  Effect.flatMap(dialect.parse(`${base}\n${sql}`), (ast) => dialect.toDatabaseSchema(ast, "after"));

const columnsOf = async (client: Parameters<typeof values>[0]) =>
  (
    await values(
      client,
      "SELECT attname || ' ' || format_type(atttypid, atttypmod) FROM pg_attribute WHERE attrelid = 't'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum",
    )
  ).map((row) => String(row[0]));

const modelColumns = async (sql: string) =>
  (await Effect.runPromise(replay(sql))).tables
    .find((table) => table.identity.name === "t")!
    .columns.map((column) => column.name);

const refusedCodes = async (sql: string) =>
  ((await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError).diagnostics.map(
    (item) => item.code,
  );

export const alterTableActionsTests = (native: Native, server: NativeServer): void => {
  native("ADD COLUMN c, DROP COLUMN c is refused: the drop runs first", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      await assert.rejects(client.query("ALTER TABLE t ADD COLUMN c integer, DROP COLUMN c"), {
        code: "42703",
      });
      assert.deepEqual(await columnsOf(client), ["a integer", "b integer"]);
      assert.deepEqual(await refusedCodes("ALTER TABLE t ADD COLUMN c integer, DROP COLUMN c;"), [
        "UndeclaredColumn",
      ]);
    }),
  );

  native("DROP COLUMN b, ADD COLUMN b text is accepted, written in either order", () =>
    server.withDatabase(async (client) => {
      for (const sql of [
        "ALTER TABLE t DROP COLUMN b, ADD COLUMN b text",
        "ALTER TABLE t ADD COLUMN c text, DROP COLUMN a, ALTER b SET DEFAULT 1",
      ]) {
        await client.query(base);
        await client.query(sql);
        assert.deepEqual(
          (await columnsOf(client)).map((column) => column.split(" ")[0]),
          await modelColumns(`${sql};`),
          sql,
        );
        await client.query("DROP TABLE t");
      }
    }),
  );

  native("a type change and a CHECK on the new type apply together", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      const sql =
        "ALTER TABLE t ADD CONSTRAINT nonblank CHECK (a <> ''), ALTER a TYPE text USING a::text";
      await client.query(sql);
      assert.deepEqual(await columnsOf(client), ["a text", "b integer"]);
      assert.deepEqual(await modelColumns(`${sql};`), ["a", "b"]);
    }),
  );

  native("a failing second action leaves the table unchanged", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      for (const sql of [
        "ALTER TABLE t ADD COLUMN c integer, DROP COLUMN zz",
        "ALTER TABLE t DROP COLUMN b, ADD COLUMN a text",
        "ALTER TABLE t ALTER b SET DEFAULT 1, DROP COLUMN b",
      ]) {
        await assert.rejects(client.query(sql));
        assert.deepEqual(await columnsOf(client), ["a integer", "b integer"], sql);
        const codes = await refusedCodes(`${sql}; ALTER TABLE t ADD COLUMN c integer;`);
        assert.equal(codes.length, 1, sql);
      }
    }),
  );

  native("IF EXISTS skips of DROP EXPRESSION, DROP IDENTITY, columns and constraints", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      for (const sql of [
        "ALTER TABLE t ALTER b DROP EXPRESSION IF EXISTS",
        "ALTER TABLE t ALTER COLUMN b DROP IDENTITY IF EXISTS",
        "ALTER TABLE t DROP COLUMN IF EXISTS zz RESTRICT, DROP CONSTRAINT IF EXISTS zz RESTRICT",
      ]) {
        await client.query(sql);
        assert.deepEqual(await columnsOf(client), ["a integer", "b integer"], sql);
        assert.deepEqual(await modelColumns(`${sql};`), ["a", "b"], sql);
      }
      // A missing column still refuses, IF EXISTS or not.
      await assert.rejects(client.query("ALTER TABLE t ALTER zz DROP IDENTITY IF EXISTS"), {
        code: "42703",
      });
      assert.deepEqual(await refusedCodes("ALTER TABLE t ALTER zz DROP IDENTITY IF EXISTS;"), [
        "UndeclaredColumn",
      ]);
    }),
  );

  native("ADD COLUMN IF NOT EXISTS over an equal column has no effect", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      const sql = "ALTER TABLE t ADD COLUMN IF NOT EXISTS b integer";
      await client.query(sql);
      assert.deepEqual(await columnsOf(client), ["a integer", "b integer"]);
      assert.deepEqual(await modelColumns(`${sql};`), ["a", "b"]);
      // PostgreSQL skips a different column with a notice; the model refuses the statement.
      const different = "ALTER TABLE t ADD COLUMN IF NOT EXISTS b text";
      await client.query(different);
      assert.deepEqual(await columnsOf(client), ["a integer", "b integer"]);
      assert.deepEqual(await refusedCodes(`${different};`), ["IgnoredIfNotExists"]);
    }),
  );

  native("a rename is never in a list, and IF EXISTS skips a missing table", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      for (const sql of [
        "ALTER TABLE t RENAME a TO c, DROP b",
        "ALTER TABLE t DROP b, RENAME a TO c",
        "ALTER TABLE t DROP b,",
      ]) {
        await assert.rejects(client.query(sql), { code: "42601" }, sql);
      }
      await client.query("ALTER TABLE IF EXISTS missing ADD COLUMN c integer, DROP COLUMN b");
      await client.query("ALTER TABLE IF EXISTS ONLY (t) * RENAME a TO c").catch(() => undefined);
      await client.query("ALTER TABLE IF EXISTS t * RENAME a TO c");
      assert.deepEqual(await modelColumns("ALTER TABLE IF EXISTS missing DROP COLUMN b;"), [
        "a",
        "b",
      ]);
      assert.deepEqual(await columnsOf(client), ["c integer", "b integer"]);
    }),
  );
};
