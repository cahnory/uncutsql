// Hypothesis H5 of ADR 0036 on the native server: what `DROP COLUMN` without `CASCADE` removes and
// what refuses it, compared with static replay. The environment variables of `native.test.ts`
// apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const drop = "ALTER TABLE t DROP COLUMN a";

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(
      Effect.flatMap(dialect.parse(sql), (statements) => dialect.toDatabaseSchema(statements)),
    ),
  );

/** The names of the constraints and indexes of table `t`, once `a` is dropped. */
const remaining = (setup: string) =>
  server.withDatabase(async (client) => {
    await client.query(setup);
    await client.query(drop);
    const found = await client.query<{ name: string }>(
      `SELECT conname AS name FROM pg_constraint WHERE conrelid = 't'::regclass AND contype <> 'n'
       UNION SELECT indexrelid::regclass::text FROM pg_index WHERE indrelid = 't'::regclass
       ORDER BY 1`,
    );
    return found.rows.map((row) => row.name);
  });

const involved: readonly string[] = [
  "CREATE TABLE t (a int, b int); CREATE INDEX i ON t (a, b)",
  "CREATE TABLE t (a int, b int, UNIQUE (a, b))",
  "CREATE TABLE t (a int, b int, PRIMARY KEY (a, b))",
  "CREATE TABLE t (a int, b int, CHECK (a > b))",
  "CREATE TABLE t (a int, b int); CREATE INDEX i ON t ((a + b))",
  "CREATE TABLE t (a int, b int); CREATE INDEX i ON t (b) WHERE a > 0",
  "CREATE TABLE t (a int, b int); CREATE INDEX i ON t (b) INCLUDE (a)",
  "CREATE TABLE p (x int, y int, UNIQUE (x, y)); CREATE TABLE t (a int, b int, FOREIGN KEY (a, b) REFERENCES p (x, y))",
];

native("DROP COLUMN removes every index and constraint that involves the column", async () => {
  for (const setup of involved) {
    assert.deepEqual(await remaining(setup), [], setup);
    const result = replay(`${setup}; ${drop}`);
    assert.ok(Result.isSuccess(result), setup);
    const table = result.success.tables.find((item) => item.name === "t")!;
    assert.deepEqual(table.constraints, [], setup);
    assert.deepEqual(table.indexes ?? [], [], setup);
  }
});

const trigger =
  "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'; CREATE TRIGGER g BEFORE UPDATE OF a ON t FOR EACH ROW EXECUTE FUNCTION f()";

const refusing: readonly string[] = [
  "CREATE TABLE t (a int UNIQUE, b int REFERENCES t (a))",
  "CREATE TABLE t (a int UNIQUE, b int); CREATE TABLE o (x int REFERENCES t (a))",
  "CREATE TABLE t (a int, b int GENERATED ALWAYS AS (a) STORED)",
  "CREATE TABLE t (a int, b int); CREATE VIEW v AS SELECT b FROM t WHERE a > 0",
  `CREATE TABLE t (a int, b int); ${trigger}`,
  "CREATE TABLE t (a serial, b int); CREATE TABLE o (x int DEFAULT nextval('t_a_seq'))",
];

native("DROP COLUMN is refused while another object uses the column", async () => {
  for (const setup of refusing) {
    await assert.rejects(remaining(setup), /because other objects depend on it/, setup);
    const result = replay(`${setup}; ${drop}`);
    assert.ok(Result.isFailure(result), setup);
    assert.match(String(result.failure), /depends on/, setup);
  }
});

native("renames keep constraint names and the output columns of a * view", async () => {
  const script =
    "CREATE TABLE t (a int PRIMARY KEY, c int); CREATE VIEW v AS SELECT * FROM t; ALTER TABLE t RENAME TO u; ALTER TABLE u RENAME COLUMN c TO d";
  const found = await server.withDatabase(async (client) => {
    await client.query(script);
    const rows = await client.query<{ name: string }>(
      `SELECT conname AS name FROM pg_constraint WHERE conrelid = 'u'::regclass AND contype <> 'n'
       UNION ALL SELECT attname FROM pg_attribute WHERE attrelid = 'v'::regclass AND attnum > 0`,
    );
    return rows.rows.map((row) => row.name).toSorted();
  });
  assert.deepEqual(found, ["a", "c", "t_pkey"]);
  const result = replay(`${script}; ALTER TABLE u DROP CONSTRAINT t_pkey`);
  assert.ok(Result.isSuccess(result));
});
