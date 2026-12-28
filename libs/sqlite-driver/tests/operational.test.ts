// Operational statements in a migration body (ADR 0053 Decision 5.2).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import type { DatabaseSchema } from "@uncutsql/core";
import { schema, toDatabaseSchema } from "@uncutsql/sqlite";

import { applyMigrations } from "../src/index.ts";

const model = (sql: string) => Effect.runSync(Effect.flatMap(schema.decode(sql), toDatabaseSchema));
// These tests are about what runs, not about the resulting schema.
const verify = (_actual: DatabaseSchema, _expected: DatabaseSchema) => Effect.void;

const database = (context: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-operational-"));
  context.after(() => rmSync(directory, { recursive: true }));
  const path = join(directory, "app.sqlite");
  return {
    apply: (...scripts: string[]) =>
      Effect.runPromise(
        applyMigrations(
          path,
          scripts.map((up, index) =>
            migrationSource({ down: { reason: "No rollback." }, id: index + 1, up }),
          ),
          model("CREATE TABLE t (x)"),
          verify,
        ),
      ),
    names: (sql: string) => {
      const connection = new DatabaseSync(path);
      try {
        return connection
          .prepare(sql)
          .all()
          .map((row) => String(row.name));
      } finally {
        connection.close();
      }
    },
  };
};

const tables = "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name";
const applied = "SELECT id AS name FROM __uncutsql_migrations ORDER BY id";

test("VACUUM is refused before any statement of its migration runs", async (context) => {
  const target = database(context);
  const first = "BEGIN; CREATE TABLE t (x); COMMIT;";
  await target.apply(first);
  await assert.rejects(target.apply(first, "BEGIN; CREATE TABLE a(x); VACUUM; COMMIT;"), {
    message: "Execute migration 2: statement 3 cannot run inside the migration transaction: VACUUM",
  });
  assert.deepEqual(target.names(tables), ["__uncutsql_migrations", "t"]);
  assert.deepEqual(target.names(applied), ["1"]);
});

for (const statement of ["ATTACH 'other.sqlite' AS aux", "detach DATABASE aux"]) {
  const verb = statement.split(" ")[0]!.toUpperCase();
  test(`${verb} is refused before any statement of its migration runs`, async (context) => {
    const target = database(context);
    const first = "BEGIN; CREATE TABLE t (x); COMMIT;";
    await target.apply(first);
    // The first statement of the second migration would fail if it ran.
    await assert.rejects(
      target.apply(first, `BEGIN; CREATE TABLE t (y); -- then\n ${statement}; COMMIT;`),
      {
        message: `Execute migration 2: statement 3: UncutSQL checks the migration but does not run attached databases: ${statement}`,
      },
    );
    assert.deepEqual(target.names(tables), ["__uncutsql_migrations", "t"]);
    assert.deepEqual(target.names(applied), ["1"]);
  });
}

test("a virtual table of a module the connection lacks is refused before any statement", async (context) => {
  const target = database(context);
  const first = "BEGIN; CREATE TABLE t (x); COMMIT;";
  await target.apply(first);
  const statement =
    'CREATE VIRTUAL TABLE IF NOT EXISTS main."using" /* USING fts5 */ USING NoMod(a)';
  await assert.rejects(target.apply(first, `BEGIN; CREATE TABLE a (y); ${statement}; COMMIT;`), {
    message: `Execute migration 2: statement 3: UncutSQL checks the migration but this connection has no module \`NoMod\`: ${statement}`,
  });
  assert.deepEqual(target.names(tables), ["__uncutsql_migrations", "t"]);
  assert.deepEqual(target.names(applied), ["1"]);
});

test("a known module applies in any case and quoting", async (context) => {
  const target = database(context);
  await target.apply(`BEGIN;
    CREATE VIRTUAL TABLE a USING FtS5(x);
    create virtual table if not exists main.[using] using "RTREE"(id, x0, x1);
    CREATE VIRTUAL TABLE b USING -- module
      [Fts4](x);
    CREATE VIRTUAL TABLE c USING \`fts3\`(x);
    CREATE VIRTUAL TABLE d USING 'Geopoly'(x);
    COMMIT;`);
  assert.deepEqual(
    target.names(
      "SELECT name FROM pragma_table_list WHERE type = 'virtual' AND schema = 'main' ORDER BY name",
    ),
    ["a", "b", "c", "d", "using"],
  );
});

test("EXPLAIN ATTACH is left to the authorizer", async (context) => {
  const target = database(context);
  await assert.rejects(target.apply("BEGIN; EXPLAIN ATTACH '' AS aux; COMMIT;"), {
    message:
      "Execute migration 1: UncutSQL checks the migration but does not run attached databases",
  });
});

test("semicolons in strings, names and trigger bodies do not split statements", async (context) => {
  const target = database(context);
  await assert.rejects(
    target.apply(`BEGIN;
      CREATE TABLE t (x DEFAULT '; VACUUM;', "; VACUUM;");
      CREATE TRIGGER tr AFTER INSERT ON t BEGIN
        SELECT CASE WHEN 1 THEN 2 END; SELECT 'END;';
      END;
      /* ; */ vacuum
        main INTO 'copy.sqlite';
      COMMIT;`),
    /statement 4 cannot run inside the migration transaction: vacuum main INTO 'copy\.sqlite'$/,
  );
  await target.apply(`BEGIN;
    CREATE TABLE t (x DEFAULT '; VACUUM;');
    CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; SELECT '; VACUUM;'; END;
    COMMIT;`);
  assert.deepEqual(target.names(applied), ["1"]);
});

test("ANALYZE and REINDEX run in a migration body", async (context) => {
  const target = database(context);
  await target.apply(`BEGIN;
    CREATE TABLE t (x TEXT);
    CREATE INDEX i ON t (x);
    ANALYZE t;
    ANALYZE main.i;
    REINDEX;
    REINDEX nocase;
    REINDEX main.t;
    REINDEX i;
    COMMIT;`);
  assert.deepEqual(target.names(applied), ["1"]);
  assert.ok(target.names(tables).includes("sqlite_stat1"));
});

test("an ANALYZE of the whole database reaches the history table and is refused", async (context) => {
  const target = database(context);
  for (const statement of ["ANALYZE", "ANALYZE main"]) {
    await assert.rejects(
      target.apply(`BEGIN; CREATE TABLE t (x); ${statement}; COMMIT;`),
      /cannot access the applied-history table/,
    );
  }
});
