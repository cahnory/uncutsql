// Probes behind the PostgreSQL down tail re-creation of ADR 0047 Decision 6 (DMG-10-9): copying
// a column without `UPDATE`, and what the objects attached to it do. The column order read back by
// introspection is probed in `libs/postgresql-driver`. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { dialect } from "../../src/index.ts";
import { values } from "./expand-contract.ts";
import type { Client, Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

/** Renames `column` aside and adds it back at the end of `table` with its values, without `UPDATE`. */
const copy = (table: string, column: string, type: string): string => `
  ALTER TABLE ${table} RENAME COLUMN ${column} TO __uncutsql_old_${column};
  ALTER TABLE ${table} ADD COLUMN ${column} ${type}
    GENERATED ALWAYS AS (__uncutsql_old_${column}) STORED;
  ALTER TABLE ${table} ALTER COLUMN ${column} DROP EXPRESSION;
`;

const drop = (table: string, column: string): string =>
  `ALTER TABLE ${table} DROP COLUMN __uncutsql_old_${column};`;

/** The live columns of `table` with their numbers, in order. */
const columns = (client: Client, table: string) =>
  values(
    client,
    `SELECT attname, attnum FROM pg_attribute
     WHERE attrelid = '${table}'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`,
  );

/** The copied columns: name, type as `ADD COLUMN` writes it, and two literals. */
const typed = [
  ["i", "integer", "1", "-2147483648"],
  ["n", "numeric", "1.500", "'NaN'"],
  ["s", 'text COLLATE "POSIX"', "'a'", "''"],
  ["j", "jsonb", `'{"b": 1, "a": [null]}'`, "'null'"],
  ["a", "integer[]", "'{{1,NULL},{3,4}}'", "'[0:1]={5,6}'"],
  ["z", "timestamptz", "'2026-12-07 10:00:00.123456+02'", "'infinity'"],
  ["e", "mood", "'ok'", "'sad'"],
  ["d", "positive", "7", "8"],
] as const;

export const tailRecreationTests = (native: Native, server: NativeServer): void => {
  native("a column is copied through a generated column without firing a trigger", () =>
    server.withDatabase(async (client) => {
      const names = typed.map(([name]) => name);
      await client.query(`
        CREATE TYPE mood AS ENUM ('sad', 'ok');
        CREATE DOMAIN positive AS integer NOT NULL CHECK (VALUE > 0);
        CREATE TABLE t (k integer, ${typed.map(([name, type]) => `${name} ${type}`).join(", ")});
        INSERT INTO t VALUES (1, ${typed.map((column) => column[2]).join(", ")});
        INSERT INTO t VALUES (2, ${typed.map((column) => column[3]).join(", ")});
        -- The domain refuses NULL, so its column keeps a value.
        INSERT INTO t (k, d) VALUES (3, 9);
        CREATE TABLE log (event text);
        CREATE FUNCTION record() RETURNS trigger LANGUAGE plpgsql
          AS 'BEGIN INSERT INTO log VALUES (TG_NAME); RETURN NEW; END';
        CREATE TRIGGER before_update BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION record();
        CREATE TRIGGER after_update AFTER UPDATE ON t FOR EACH ROW EXECUTE FUNCTION record();
        CREATE TRIGGER of_columns BEFORE UPDATE OF ${names.join(", ")} ON t
          FOR EACH ROW EXECUTE FUNCTION record();
      `);
      const rows = `SELECT ${names.map((name) => `${name}::text`).join(", ")} FROM t ORDER BY k`;
      const before = await values(client, rows);

      await client.query("BEGIN");
      for (const [name, type] of typed) {
        await client.query(copy("t", name, type));
      }
      // The `UPDATE OF` trigger followed the old columns: it goes before their drop.
      await client.query("DROP TRIGGER of_columns ON t");
      for (const [name] of typed) {
        await client.query(drop("t", name));
      }
      await client.query("COMMIT");

      assert.deepEqual(await values(client, rows), before);
      assert.deepEqual(await values(client, "SELECT * FROM log"), []);
      assert.deepEqual(
        await values(
          client,
          `SELECT collname FROM pg_attribute a JOIN pg_collation c ON c.oid = a.attcollation
           WHERE attrelid = 't'::regclass AND attname = 's'`,
        ),
        [["POSIX"]],
      );
    }),
  );

  native("an UPDATE OF trigger blocks the drop of its temporary column", () =>
    server.withDatabase(async (client) => {
      await client.query(`
        CREATE TABLE t (c integer);
        CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
        CREATE TRIGGER g BEFORE UPDATE OF c ON t FOR EACH ROW EXECUTE FUNCTION f();
        ${copy("t", "c", "integer")}
      `);
      await assert.rejects(client.query(drop("t", "c")), { code: "2BP01" });
      await client.query(`DROP TRIGGER g ON t; ${drop("t", "c")}`);
    }),
  );

  for (const mode of ["ALWAYS", "BY DEFAULT"]) {
    native(`a copied identity column GENERATED ${mode} continues its sequence`, () =>
      server.withDatabase(async (client) => {
        await client.query(`
          CREATE TABLE t (c integer GENERATED ${mode} AS IDENTITY (START 10 INCREMENT 5), v text);
          INSERT INTO t (v) VALUES ('a'), ('b'), ('c');
          -- The last value is deleted: the position is the sequence's, not max(c).
          DELETE FROM t WHERE v = 'c';
          BEGIN;
          ${copy("t", "c", "integer")}
        `);
        const identity = `ALTER TABLE t ALTER COLUMN c
          ADD GENERATED ${mode} AS IDENTITY (START 10 INCREMENT 5)`;
        // An identity needs `NOT NULL` first.
        await client.query("SAVEPOINT nullable");
        await assert.rejects(client.query(identity), { code: "55000" });
        await client.query(`
          ROLLBACK TO nullable;
          ALTER TABLE t ALTER COLUMN c SET NOT NULL;
          ${identity};
        `);
        // The old sequence still holds the default name.
        assert.deepEqual(await values(client, "SELECT pg_get_serial_sequence('t', 'c')"), [
          ["public.t_c_seq1"],
        ]);
        await client.query(`
          SELECT setval('t_c_seq1', last_value, is_called) FROM t_c_seq;
          ${drop("t", "c")}
          INSERT INTO t (v) VALUES ('d');
          COMMIT;
        `);
        assert.deepEqual(await values(client, "SELECT c, v FROM t ORDER BY c"), [
          [10, "a"],
          [15, "b"],
          [25, "d"],
        ]);
      }),
    );
  }

  native("a renamed identity sequence frees its name, and an unused position is kept", () =>
    server.withDatabase(async (client) => {
      await client.query(`
        CREATE TABLE t (c integer GENERATED ALWAYS AS IDENTITY (START 10));
        BEGIN;
        ${copy("t", "c", "integer")}
        ALTER SEQUENCE t_c_seq RENAME TO __uncutsql_old_t_c_seq;
        ALTER TABLE t ALTER COLUMN c SET NOT NULL;
        ALTER TABLE t ALTER COLUMN c ADD GENERATED ALWAYS AS IDENTITY (START 10);
        SELECT setval('t_c_seq', last_value, is_called) FROM __uncutsql_old_t_c_seq;
        ${drop("t", "c")}
        INSERT INTO t DEFAULT VALUES;
        COMMIT;
      `);
      assert.deepEqual(await values(client, "SELECT c, pg_get_serial_sequence('t', 'c') FROM t"), [
        [10, "public.t_c_seq"],
      ]);
    }),
  );

  native("the dialect replays the identity continuation that PostgreSQL runs", () =>
    server.withDatabase(async (client) => {
      const parent = "CREATE TABLE t (c integer GENERATED ALWAYS AS IDENTITY (START 10));";
      const migration = `BEGIN;
        ALTER SEQUENCE t_c_seq RENAME TO __uncutsql_old_t_c_seq;
        ${copy("t", "c", "integer")}
        ALTER TABLE t ALTER COLUMN c SET NOT NULL;
        ALTER TABLE t ALTER COLUMN c ADD GENERATED ALWAYS AS IDENTITY (START 10);
        SELECT setval('t_c_seq', last_value, is_called) FROM __uncutsql_old_t_c_seq;
        ${drop("t", "c")}
        COMMIT;`;
      const documents = [parent, migration].map((sql) => Effect.runSync(dialect.parse(sql)));
      Effect.runSync(dialect.toDatabaseSchema(dialect.combineSchemas!(documents)));
      await client.query(parent);
      await client.query(migration);
    }),
  );

  native("a NOT NULL constraint keeps its name on the temporary column", () =>
    server.withDatabase(async (client) => {
      const named = `SELECT conname FROM pg_constraint
        WHERE conrelid = 't'::regclass AND contype = 'n' ORDER BY 1`;
      await client.query(`
        CREATE TABLE t (c integer NOT NULL);
        BEGIN;
        ${copy("t", "c", "integer")}
        SAVEPOINT copied;
        ALTER TABLE t ALTER COLUMN c SET NOT NULL;
        ${drop("t", "c")}
      `);
      assert.deepEqual(await values(client, named), [["t_c_not_null1"]]);
      // A primary key sets `NOT NULL` implicitly, under the same suffixed name.
      await client.query("ROLLBACK TO copied; ALTER TABLE t ADD PRIMARY KEY (c)");
      assert.deepEqual(await values(client, named), [["t_c_not_null"], ["t_c_not_null1"]]);
      // Dropping the old constraint first gives the new one the default name.
      await client.query(`
        ROLLBACK TO copied;
        ALTER TABLE t ALTER COLUMN __uncutsql_old_c DROP NOT NULL;
        ALTER TABLE t ALTER COLUMN c SET NOT NULL;
        ${drop("t", "c")}
        COMMIT;
      `);
      assert.deepEqual(await values(client, named), [["t_c_not_null"]]);
    }),
  );

  native("incoming foreign keys are re-created on a copied key and validate", () =>
    server.withDatabase(async (client) => {
      await client.query(`
        CREATE TABLE p (id integer CONSTRAINT p_pkey PRIMARY KEY, code text, CONSTRAINT p_code_key UNIQUE (code));
        CREATE TABLE c (
          p integer CONSTRAINT c_p_fkey REFERENCES p ON DELETE CASCADE,
          code text CONSTRAINT c_code_fkey REFERENCES p (code)
        );
        INSERT INTO p VALUES (1, 'a'), (2, 'b');
        INSERT INTO c VALUES (1, 'b'), (NULL, NULL);
        BEGIN;
        ${copy("p", "id", "integer")}
        ${copy("p", "code", "text")}
        ALTER TABLE c DROP CONSTRAINT c_p_fkey;
        ALTER TABLE c DROP CONSTRAINT c_code_fkey;
        ALTER TABLE p DROP CONSTRAINT p_pkey;
        ALTER TABLE p DROP CONSTRAINT p_code_key;
        ALTER TABLE p ADD CONSTRAINT p_pkey PRIMARY KEY (id);
        ALTER TABLE p ADD CONSTRAINT p_code_key UNIQUE (code);
        ALTER TABLE c ADD CONSTRAINT c_p_fkey FOREIGN KEY (p) REFERENCES p ON DELETE CASCADE;
        ALTER TABLE c ADD CONSTRAINT c_code_fkey FOREIGN KEY (code) REFERENCES p (code);
        ${drop("p", "id")}
        ${drop("p", "code")}
        COMMIT;
      `);
      assert.deepEqual(
        await values(
          client,
          `SELECT conname, convalidated, pg_get_constraintdef(oid) FROM pg_constraint
           WHERE conrelid = 'c'::regclass ORDER BY conname`,
        ),
        [
          ["c_code_fkey", true, "FOREIGN KEY (code) REFERENCES p(code)"],
          ["c_p_fkey", true, "FOREIGN KEY (p) REFERENCES p(id) ON DELETE CASCADE"],
        ],
      );
      for (const orphan of ["(3, NULL)", "(NULL, 'z')"]) {
        await assert.rejects(client.query(`INSERT INTO c VALUES ${orphan}`), { code: "23503" });
      }
      assert.deepEqual(await values(client, "SELECT p, code FROM c ORDER BY p"), [
        [1, "b"],
        [null, null],
      ]);
    }),
  );

  native("dropped column numbers are not reused until the table is rebuilt", () =>
    server.withDatabase(async (client) => {
      await client.query(`
        CREATE TABLE t (a integer, b integer, c integer);
        INSERT INTO t VALUES (1, 2, 3);
        BEGIN;
        ${copy("t", "b", "integer")}
        ${copy("t", "c", "integer")}
        ${drop("t", "b")}
        ${drop("t", "c")}
        COMMIT;
      `);
      assert.deepEqual(await columns(client, "t"), [
        ["a", 1],
        ["b", 4],
        ["c", 5],
      ]);
      await client.query(`
        BEGIN;
        CREATE TABLE __uncutsql_new_t (a integer, b integer, c integer);
        INSERT INTO __uncutsql_new_t SELECT a, b, c FROM t;
        DROP TABLE t;
        ALTER TABLE __uncutsql_new_t RENAME TO t;
        COMMIT;
      `);
      assert.deepEqual(await columns(client, "t"), [
        ["a", 1],
        ["b", 2],
        ["c", 3],
      ]);
      assert.deepEqual(await values(client, "SELECT * FROM t"), [[1, 2, 3]]);
    }),
  );

  native("a policy blocks the drop of a temporary column and the transaction rolls back", () =>
    server.withDatabase(async (client) => {
      await client.query(`
        CREATE TABLE t (c integer);
        INSERT INTO t VALUES (1);
        CREATE POLICY own ON t USING (c > 0);
      `);
      // Its own query: `BEGIN` would take the earlier statements of one query into the transaction.
      await client.query(`
        BEGIN;
        ${copy("t", "c", "integer")}
      `);
      assert.deepEqual(await values(client, "SELECT qual FROM pg_policies"), [
        ["(__uncutsql_old_c > 0)"],
      ]);
      await assert.rejects(client.query(drop("t", "c")), { code: "2BP01" });
      await client.query("ROLLBACK");
      assert.deepEqual(await columns(client, "t"), [["c", 1]]);
      assert.deepEqual(await values(client, "SELECT qual FROM pg_policies"), [["(c > 0)"]]);
    }),
  );

  native("a column grant follows the temporary column and disappears with it", () =>
    server.withDatabase(async (client) => {
      // `public` instead of a role: roles belong to the cluster, not to the test database.
      const granted = `SELECT attname FROM pg_attribute
        WHERE attrelid = 't'::regclass AND attacl IS NOT NULL`;
      await client.query(`
        CREATE TABLE t (c integer);
        GRANT SELECT (c) ON t TO public;
        BEGIN;
        ${copy("t", "c", "integer")}
      `);
      assert.deepEqual(await values(client, granted), [["__uncutsql_old_c"]]);
      await client.query(`${drop("t", "c")} COMMIT;`);
      assert.deepEqual(await values(client, granted), []);
    }),
  );

  native("a view and a generated column block the drop until re-created", () =>
    server.withDatabase(async (client) => {
      await client.query(`
        CREATE TABLE t (c integer, g integer GENERATED ALWAYS AS (c * 10) STORED);
        INSERT INTO t VALUES (1);
        CREATE VIEW v AS SELECT c FROM t;
        BEGIN;
        ${copy("t", "c", "integer")}
        SAVEPOINT copied;
      `);
      await assert.rejects(client.query(drop("t", "c")), { code: "2BP01" });
      // `CREATE OR REPLACE VIEW` re-binds the view, `SET EXPRESSION` the generated column.
      for (const rebound of [
        "CREATE OR REPLACE VIEW v AS SELECT c FROM t",
        "ALTER TABLE t ALTER COLUMN g SET EXPRESSION AS (c * 10)",
      ]) {
        await client.query(`ROLLBACK TO copied; ${rebound}`);
        await assert.rejects(client.query(drop("t", "c")), { code: "2BP01" }, rebound);
      }
      await client.query(`
        ROLLBACK TO copied;
        CREATE OR REPLACE VIEW v AS SELECT c FROM t;
        ALTER TABLE t ALTER COLUMN g SET EXPRESSION AS (c * 10);
        ${drop("t", "c")}
        COMMIT;
      `);
      assert.deepEqual(await values(client, "SELECT v.c, t.g FROM v, t"), [[1, 10]]);
    }),
  );
};
