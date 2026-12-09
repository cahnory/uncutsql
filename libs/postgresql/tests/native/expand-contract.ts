// Probes behind the ADR 0047 Decision 2 amendment (DMG-10): how PostgreSQL treats generated
// columns, primary keys and foreign keys around an expand, fill and contract. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";

import type { NativeServer } from "./server.ts";

export type Native = (name: string, body: (t: TestContext) => Promise<void>) => void;

export type Client = Parameters<Parameters<NativeServer["withDatabase"]>[0]>[0];

export const values = async (client: Client, query: string): Promise<unknown[][]> =>
  (await client.query({ rowMode: "array", text: query })).rows;

/** The definitions of the constraints of `table`, `NOT NULL` ones excluded, by name. */
const constraints = (client: Client, table: string) =>
  values(
    client,
    `SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
     WHERE conrelid = '${table}'::regclass AND contype <> 'n' ORDER BY conname`,
  );

const notNull = async (client: Client, table: string, column: string): Promise<unknown> =>
  (
    await values(
      client,
      `SELECT attnotnull FROM pg_attribute
       WHERE attrelid = '${table}'::regclass AND attname = '${column}'`,
    )
  )[0]![0];

export const expandContractTests = (native: Native, server: NativeServer): void => {
  native("a new generated column over a filled column exists relaxed during the fill", () =>
    server.withDatabase(async (client) => {
      await client.query(`
        CREATE TABLE t (old integer);
        INSERT INTO t VALUES (1), (2);
        BEGIN;
        ALTER TABLE t ADD COLUMN n integer;
        ALTER TABLE t ADD COLUMN g integer GENERATED ALWAYS AS (n * 10) STORED;
      `);
      assert.deepEqual(await values(client, "SELECT g FROM t"), [[null], [null]]);
      await client.query("UPDATE t SET n = old + 1");
      assert.deepEqual(await values(client, "SELECT g FROM t ORDER BY g"), [[20], [30]]);
      await client.query("ALTER TABLE t ALTER COLUMN g SET NOT NULL; COMMIT");

      // `NOT NULL` is a restriction: it cannot be declared before the fill.
      await assert.rejects(
        client.query(
          "ALTER TABLE t ADD COLUMN x integer GENERATED ALWAYS AS (NULL) STORED NOT NULL",
        ),
        { code: "23502" },
      );
      // A stored expression runs over the unfilled rows, kept defaults included.
      await client.query("ALTER TABLE t ADD COLUMN d integer DEFAULT 0");
      await assert.rejects(
        client.query("ALTER TABLE t ADD COLUMN q integer GENERATED ALWAYS AS (1 / d) STORED"),
        { code: "22012" },
      );
    }),
  );

  for (const storage of ["STORED", "VIRTUAL"]) {
    native(`an existing ${storage} generated column follows a temporary rename`, () =>
      server.withDatabase(async (client) => {
        await client.query(`
          CREATE TABLE t (a integer, g integer GENERATED ALWAYS AS (a * 10) ${storage} NOT NULL);
          INSERT INTO t VALUES (1);
          ALTER TABLE t RENAME COLUMN a TO __uncutsql_old_a;
          ALTER TABLE t ADD COLUMN a integer;
        `);
        // Pointing it at the new column before the fill fails its `NOT NULL`.
        await assert.rejects(
          client.query("ALTER TABLE t ALTER COLUMN g SET EXPRESSION AS (a * 10)"),
          {
            code: "23502",
          },
        );
        await client.query("UPDATE t SET a = __uncutsql_old_a + 1");
        assert.deepEqual(await values(client, "SELECT g FROM t"), [[10]]);
        await assert.rejects(client.query("ALTER TABLE t DROP COLUMN __uncutsql_old_a"), {
          code: "2BP01",
        });
        await client.query(`
          ALTER TABLE t ALTER COLUMN g SET EXPRESSION AS (a * 10);
          ALTER TABLE t DROP COLUMN __uncutsql_old_a;
        `);
        assert.deepEqual(await values(client, "SELECT g FROM t"), [[20]]);
      }),
    );
  }

  native("a primary key added during expand makes a relaxed column NOT NULL", () =>
    server.withDatabase(async (client) => {
      await client.query("CREATE TABLE t (old integer); INSERT INTO t VALUES (1)");
      await assert.rejects(client.query("ALTER TABLE t ADD COLUMN id integer PRIMARY KEY"), {
        code: "23502",
      });
      await client.query("ALTER TABLE t ADD COLUMN id integer");
      await assert.rejects(client.query("ALTER TABLE t ADD PRIMARY KEY (id)"), { code: "23502" });
      await client.query("UPDATE t SET id = old; ALTER TABLE t ADD PRIMARY KEY (id)");
      assert.equal(await notNull(client, "t", "id"), true);
      // A table created with its primary key is not relaxed, even while empty.
      await client.query("CREATE TABLE u (id integer PRIMARY KEY, v integer)");
      await assert.rejects(client.query("INSERT INTO u (v) VALUES (1)"), { code: "23502" });
    }),
  );

  native("an existing primary key stays through an UPDATE fill and is replaced after it", () =>
    server.withDatabase(async (client) => {
      await client.query(`
        CREATE TABLE t (id integer PRIMARY KEY);
        INSERT INTO t VALUES (1), (2);
        BEGIN;
        ALTER TABLE t RENAME COLUMN id TO __uncutsql_old_id;
        ALTER TABLE t ADD COLUMN id text;
      `);
      assert.deepEqual(await constraints(client, "t"), [
        ["t_pkey", "PRIMARY KEY (__uncutsql_old_id)"],
      ]);
      await client.query("SAVEPOINT second");
      await assert.rejects(client.query("ALTER TABLE t ADD CONSTRAINT other PRIMARY KEY (id)"), {
        code: "42P16",
      });
      await client.query(`
        ROLLBACK TO second;
        UPDATE t SET id = 'k' || __uncutsql_old_id;
        ALTER TABLE t DROP CONSTRAINT t_pkey;
        ALTER TABLE t ADD PRIMARY KEY (id);
        ALTER TABLE t DROP COLUMN __uncutsql_old_id;
        COMMIT;
      `);
      assert.deepEqual(await constraints(client, "t"), [["t_pkey", "PRIMARY KEY (id)"]]);
    }),
  );

  native("a dropped primary key leaves its columns NOT NULL until DROP NOT NULL", () =>
    server.withDatabase(async (client) => {
      await client.query("CREATE TABLE t (a integer, b integer, PRIMARY KEY (a, b))");
      await assert.rejects(client.query("ALTER TABLE t ALTER COLUMN a DROP NOT NULL"), {
        code: "42P16",
      });
      await client.query("ALTER TABLE t DROP CONSTRAINT t_pkey");
      assert.equal(await notNull(client, "t", "a"), true);
      await client.query("ALTER TABLE t ALTER COLUMN a DROP NOT NULL");
      // Dropping one column of a composite key drops the whole key.
      await client.query("ALTER TABLE t ADD PRIMARY KEY (a, b); ALTER TABLE t DROP COLUMN b");
      assert.deepEqual(await constraints(client, "t"), []);
      assert.equal(await notNull(client, "t", "a"), true);
    }),
  );

  native("a foreign key follows the temporary rename of its referenced column", () =>
    server.withDatabase(async (client) => {
      await client.query(`
        CREATE TABLE p (code text PRIMARY KEY);
        CREATE TABLE c (code text CONSTRAINT c_code_fkey REFERENCES p (code));
        INSERT INTO p VALUES ('a');
        INSERT INTO c VALUES ('a');
        ALTER TABLE p RENAME COLUMN code TO __uncutsql_old_code;
        ALTER TABLE p ADD COLUMN code text;
      `);
      assert.deepEqual(await constraints(client, "c"), [
        ["c_code_fkey", "FOREIGN KEY (code) REFERENCES p(__uncutsql_old_code)"],
      ]);
      // The new column has no key yet.
      await assert.rejects(
        client.query("ALTER TABLE c ADD CONSTRAINT other FOREIGN KEY (code) REFERENCES p (code)"),
        { code: "42830" },
      );
      // The old key is still enforced: a fill remapping the referencing values violates it.
      await client.query("UPDATE p SET code = upper(__uncutsql_old_code)");
      await assert.rejects(client.query("UPDATE c SET code = upper(code)"), { code: "23503" });
      for (const blocked of [
        "ALTER TABLE p DROP CONSTRAINT p_pkey",
        "ALTER TABLE p DROP COLUMN __uncutsql_old_code",
      ]) {
        await assert.rejects(client.query(blocked), { code: "2BP01" });
      }
      await client.query(`
        ALTER TABLE c DROP CONSTRAINT c_code_fkey;
        UPDATE c SET code = upper(code);
        ALTER TABLE p DROP COLUMN __uncutsql_old_code;
        ALTER TABLE p ADD PRIMARY KEY (code);
        ALTER TABLE c ADD CONSTRAINT c_code_fkey FOREIGN KEY (code) REFERENCES p (code);
      `);
      assert.deepEqual(await constraints(client, "c"), [
        ["c_code_fkey", "FOREIGN KEY (code) REFERENCES p(code)"],
      ]);
    }),
  );

  native("a foreign key follows its referencing column and goes with it", () =>
    server.withDatabase(async (client) => {
      await client.query(`
        CREATE TABLE p (id integer PRIMARY KEY);
        CREATE TABLE c (p integer CONSTRAINT c_p_fkey REFERENCES p);
        ALTER TABLE c RENAME COLUMN p TO __uncutsql_old_p;
        ALTER TABLE c ADD COLUMN p integer;
      `);
      assert.deepEqual(await constraints(client, "c"), [
        ["c_p_fkey", "FOREIGN KEY (__uncutsql_old_p) REFERENCES p(id)"],
      ]);
      const add = "ALTER TABLE c ADD CONSTRAINT c_p_fkey FOREIGN KEY (p) REFERENCES p";
      await assert.rejects(client.query(add), { code: "42710" });
      await client.query("ALTER TABLE c DROP COLUMN __uncutsql_old_p");
      assert.deepEqual(await constraints(client, "c"), []);
      await client.query(add);
    }),
  );
};
