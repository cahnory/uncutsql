// The libSQL lowering (ADR 0017 Decision 4), executed on the pinned engine: adding and removing
// RANDOM ROWID rebuilds the table and keeps its rowids, and a table with a vector index is rebuilt
// with an index that still answers vector_top_k.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { nativeEngine } from "./engine.ts";
import type { LibsqlDatabase } from "./engine.ts";

const engine = nativeEngine();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: engine.skip }, body);
};

/** The libSQL script from one schema source to another, as the CLI writes it. */
const script = (before: string, after: string): string =>
  Effect.runSync(
    Effect.gen(function* () {
      const previous = yield* dialect.toDatabaseSchema(yield* dialect.parse(before));
      const next = yield* dialect.toDatabaseSchema(yield* dialect.parse(after));
      const migration = planDatabaseMigration(yield* diffDatabases(previous, next));
      return yield* dialect.encodeMigration(
        yield* dialect.lowerMigration(migration, previous, next),
      );
    }),
  );

const rows = (database: LibsqlDatabase, sql: string): unknown[] =>
  database
    .prepare(sql)
    .all()
    .map((row) => ({ ...(row as object) }));

const tableSql = (database: LibsqlDatabase, name: string): string =>
  String(
    (database.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(name) as { sql: string })
      .sql,
  );

const plain = `CREATE TABLE t (a TEXT NOT NULL);`;
const random = `CREATE TABLE t (a TEXT NOT NULL) RANDOM ROWID;`;

native("adding and removing RANDOM ROWID rebuilds the table and keeps its rowids", () =>
  engine.withFile((database) => {
    database.exec(plain);
    database.exec("INSERT INTO t (rowid, a) VALUES (10, 'x'), (7000000000, 'y')");
    const added = script(plain, random);
    assert.match(
      added,
      /CREATE TABLE "main"\."__uncutsql_rebuild" \("a" TEXT NOT NULL\) RANDOM ROWID;/,
    );
    assert.match(
      added,
      /INSERT OR ROLLBACK INTO "main"\."__uncutsql_rebuild" \("rowid", "a"\) SELECT "rowid", "a" FROM "main"\."t";/,
    );
    database.exec(added);
    assert.match(tableSql(database, "t"), /RANDOM ROWID$/);
    assert.deepEqual(rows(database, "SELECT rowid AS id, a FROM t ORDER BY a"), [
      { a: "x", id: 10 },
      { a: "y", id: 7000000000 },
    ]);
    // New rows get random rowids, not the next one.
    database.exec("INSERT INTO t (a) VALUES ('z')");
    const [{ id }] = rows(database, "SELECT rowid AS id FROM t WHERE a = 'z'") as [{ id: number }];
    assert.notEqual(id, 7000000001);
    const removed = script(random, plain);
    database.exec(removed);
    assert.doesNotMatch(tableSql(database, "t"), /RANDOM/);
    assert.deepEqual(rows(database, "SELECT rowid AS id, a FROM t WHERE a <> 'z' ORDER BY a"), [
      { a: "x", id: 10 },
      { a: "y", id: 7000000000 },
    ]);
    assert.deepEqual(rows(database, "SELECT rowid AS id FROM t WHERE a = 'z'"), [{ id }]);
  }),
);

const vectors = `CREATE TABLE v (id INTEGER PRIMARY KEY, e F32_BLOB(3));
CREATE INDEX vi ON v (libsql_vector_idx(e, 'metric=cosine'));`;
const rebuilt = `CREATE TABLE v (id INTEGER PRIMARY KEY, e F32_BLOB(3), note TEXT CHECK (note <> ''));
CREATE INDEX vi ON v (libsql_vector_idx(e, 'metric=cosine'));`;

native("a table with a vector index is rebuilt, and the index answers vector_top_k", () =>
  engine.withFile((database) => {
    database.exec(vectors);
    database.exec("INSERT INTO v (e) VALUES (vector32('[1,0,0]')), (vector32('[0,1,0]'))");
    const migration = script(vectors, rebuilt);
    assert.match(migration, /DROP TABLE "main"\."v";/);
    assert.match(
      migration,
      /CREATE INDEX "main"\."vi" ON "v" \("libsql_vector_idx"\("e", 'metric=cosine'\)\);/,
    );
    database.exec(migration);
    assert.match(tableSql(database, "v"), /"note" TEXT CHECK/);
    assert.deepEqual(rows(database, "SELECT id FROM vector_top_k('vi', vector32('[0,1,0]'), 1)"), [
      { id: 2 },
    ]);
    database.exec("INSERT INTO v (e, note) VALUES (vector32('[0,0,1]'), 'n')");
    assert.deepEqual(rows(database, "SELECT id FROM vector_top_k('vi', vector32('[0,0,1]'), 1)"), [
      { id: 3 },
    ]);
    // Removing the index drops it with its shadow table; libsql_vector_meta_shadow stays.
    database.exec(
      script(
        rebuilt,
        "CREATE TABLE v (id INTEGER PRIMARY KEY, e F32_BLOB(3), note TEXT CHECK (note <> ''));",
      ),
    );
    assert.deepEqual(
      rows(database, "SELECT name FROM sqlite_schema WHERE name LIKE 'vi%' ORDER BY name"),
      [],
    );
  }),
);
