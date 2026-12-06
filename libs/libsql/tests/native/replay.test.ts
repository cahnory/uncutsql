// Static replay against the pinned engine (ADR 0036, S4-2): the files run natively, and the
// declarations libSQL then stores must give the replayed structure.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  diffStructures,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { TypeChangeLiteral } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { nativeEngine } from "./engine.ts";

const engine = nativeEngine();

const model = (sql: string) => Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema);

const generate = (before: string, after: string, fallback?: TypeChangeLiteral) =>
  Effect.runSync(
    Effect.gen(function* () {
      const previous = yield* model(before);
      const next = yield* model(after);
      const pending = yield* prepareMigrationDecisions(previous, next, dialect.typeChange);
      const decisions = pending.decisions.map((decision) => ({
        ...decision,
        resolution:
          "kind" in decision && decision.kind === "type_change_loss"
            ? { action: "accept_loss" }
            : "kind" in decision &&
                decision.kind === "type_change_failure" &&
                fallback !== undefined
              ? { fallback: { literal: fallback } }
              : { action: "accept_failure" },
      }));
      const { diff } = yield* resolveMigrationDecisions(
        previous,
        next,
        { ...pending, decisions },
        dialect.typeChange,
      );
      const migration = planDatabaseMigration(diff);
      return yield* dialect.encodeMigration(
        yield* dialect.lowerMigration(migration, previous, next),
      );
    }),
  );

const assertReplay = (files: readonly string[], target: string) =>
  Effect.runSync(
    Effect.gen(function* () {
      const replayed = yield* dialect.toDatabaseSchema(
        dialect.combineSchemas!(yield* Effect.forEach(files, dialect.parse)),
      );
      assert.deepEqual(
        (yield* diffStructures(dialect, yield* model(target), replayed)).changes,
        [],
      );
    }),
  );

test("libSQL failure guard rolls back before the INTEGER copy", { skip: engine.skip }, () =>
  engine.withMemory((database) => {
    const source = "CREATE TABLE t (v TEXT) STRICT;";
    const target = "CREATE TABLE t (v INTEGER) STRICT;";
    const script = generate(source, target);
    assertReplay([source, script], target);
    assert.match(script, /INSERT OR ROLLBACK INTO "temp"\."__uncutsql_type_change_guard"/);
    database.exec(`${source} INSERT INTO t VALUES ('0012'), ('abc');`);
    const structure = database.prepare("SELECT sql FROM sqlite_schema").all();
    assert.throws(() => database.exec(script), {
      message:
        "CHECK constraint failed: type_change_failure: main.t.v has values that cannot convert to INTEGER",
    });
    assert.deepEqual(database.prepare("SELECT v FROM t ORDER BY rowid").all(), [
      { v: "0012" },
      { v: "abc" },
    ]);
    assert.deepEqual(database.prepare("SELECT sql FROM sqlite_schema").all(), structure);
    assert.deepEqual(database.prepare("SELECT name FROM temp.sqlite_schema").all(), []);
    database.exec("DELETE FROM t WHERE v='abc';");
    database.exec(script);
    assert.deepEqual(database.prepare("SELECT v FROM t").all(), [{ v: 12 }]);
  }),
);

test(
  "libSQL normalizes NUMERIC and applies fallbacks to the old storage classes",
  { skip: engine.skip },
  () =>
    engine.withMemory((database) => {
      const source = `CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT, spelling TEXT) WITHOUT ROWID;
      CREATE TABLE s (id INTEGER PRIMARY KEY, input ANY, v INTEGER AS (input) VIRTUAL, spelling TEXT, kept INT) STRICT;`;
      const target = `CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER, spelling NUMERIC) WITHOUT ROWID;
      CREATE TABLE s (id INTEGER PRIMARY KEY, input ANY, v REAL, spelling ANY, kept INTEGER) STRICT;`;
      const script = generate(source, target, 7);
      assertReplay([source, script], target);
      assert.match(script, /THEN CAST\(CAST\("spelling" AS NUMERIC\) AS INTEGER\)/);
      assert.match(script, /THEN CAST\("spelling" AS ANY\) ELSE 7 END, CAST\("kept" AS INTEGER\)/);
      assert.doesNotMatch(script, /type_change_failure/);
      database.exec(`${source}
      INSERT INTO t VALUES (1,'0012','4503599627370496.0'), (2,' 12','1e2'), (3,'1e2','12abc'),
        (4,'abc',NULL), (5,'12abc',NULL), (6,x'FF',NULL), (7,x'3132',NULL), (8,NULL,NULL);
      INSERT INTO s (id,input,spelling,kept) VALUES (1,'abc','4503599627370496.0',12), (2,'1e2','abc',13);`);
      database.exec(script);
      assert.deepEqual(
        database
          .prepare("SELECT v, typeof(spelling) AS storage, spelling FROM t ORDER BY id")
          .all(),
        [
          { spelling: 4503599627370496, storage: "integer", v: 12 },
          { spelling: 100, storage: "integer", v: 12 },
          { spelling: 7, storage: "integer", v: 7 },
          { spelling: null, storage: "null", v: 7 },
          { spelling: null, storage: "null", v: 7 },
          { spelling: null, storage: "null", v: 7 },
          { spelling: null, storage: "null", v: 12 },
          { spelling: null, storage: "null", v: null },
        ],
      );
      assert.deepEqual(
        database
          .prepare("SELECT v, typeof(spelling) AS storage, spelling, kept FROM s ORDER BY id")
          .all(),
        [
          { kept: 12, spelling: 4503599627370496, storage: "real", v: 7 },
          { kept: 13, spelling: 7, storage: "integer", v: 100 },
        ],
      );
    }),
);

const table = (type: string) =>
  `CREATE TABLE t (id INTEGER PRIMARY KEY, label ${type}, e F32_BLOB(3)) RANDOM ROWID;
  CREATE INDEX t_e ON t (libsql_vector_idx(e));`;
const added = `CREATE TABLE s (id INTEGER PRIMARY KEY) RANDOM ROWID;`;
const extended = `CREATE TABLE s (id INTEGER PRIMARY KEY, e F32_BLOB(3)) RANDOM ROWID;
  CREATE INDEX s_e ON s (libsql_vector_idx(e));`;

test(
  "static replay of ADD COLUMN and a rebuild equals the declarations libSQL stores",
  { skip: engine.skip },
  () =>
    engine.withMemory((database) => {
      const before = `${table("TEXT")}\n${added}`;
      const after = `${table("INTEGER")}\n${extended}`;
      const files = [generate("", before), generate(before, after)];
      assert.match(files[1]!, /ADD COLUMN "e"/);
      assert.match(files[1]!, /RENAME TO "t"/);
      for (const file of files) {
        database.exec(file);
      }
      // The shadow objects of vector indexes are libSQL's own.
      const stored = database
        .prepare(
          `SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite%'
          AND name NOT LIKE '%\\_shadow%' ESCAPE '\\' ORDER BY rowid`,
        )
        .all()
        .map((row) => `${(row as { sql: string }).sql};`)
        .join("\n");
      Effect.runSync(
        Effect.gen(function* () {
          const replayed = yield* dialect.toDatabaseSchema(
            dialect.combineSchemas!(yield* Effect.forEach(files, dialect.parse)),
          );
          for (const expected of [yield* model(after), yield* model(stored)]) {
            assert.deepEqual((yield* diffStructures(dialect, expected, replayed)).changes, []);
          }
        }),
      );
    }),
);
