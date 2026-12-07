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

type LossAnswer = "accept_loss" | "guard";

const model = (sql: string) => Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema);

const generate = (
  before: string,
  after: string,
  fallback?: TypeChangeLiteral,
  loss: LossAnswer = "accept_loss",
) =>
  Effect.runSync(
    Effect.gen(function* () {
      const previous = yield* model(before);
      const next = yield* model(after);
      const pending = yield* prepareMigrationDecisions(previous, next, dialect.typeChange);
      const decisions = pending.decisions.map((decision) => ({
        ...decision,
        resolution:
          "kind" in decision && decision.kind === "type_change_loss"
            ? { action: loss }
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

test(
  "libSQL failure guards run first and fallbacks still check convertible values for loss",
  { skip: engine.skip },
  () =>
    engine.withMemory((database) => {
      const source = "CREATE TABLE t (v ANY) STRICT;";
      const target = "CREATE TABLE t (v INTEGER) STRICT;";
      const guards = generate(source, target, undefined, "guard");
      const fallback = generate(source, target, 7, "guard");
      const accepted = generate(source, target);
      for (const script of [guards, fallback, accepted]) {
        assertReplay([source, script], target);
      }
      assert.match(guards, /INSERT OR ROLLBACK INTO "temp"\."__uncutsql_type_change_guard"/);
      assert.doesNotMatch(fallback, /type_change_failure/);
      database.exec(`${source} INSERT INTO t VALUES ('0012'), ('abc');`);
      const structure = database.prepare("SELECT sql FROM sqlite_schema").all();
      assert.throws(() => database.exec(guards), {
        message:
          "CHECK constraint failed: type_change_failure: main.t.v has values that cannot convert to INTEGER",
      });
      assert.throws(() => database.exec(fallback), {
        message:
          "CHECK constraint failed: type_change_loss: main.t.v would lose information converting to INTEGER",
      });
      assert.deepEqual(database.prepare("SELECT v FROM t ORDER BY rowid").all(), [
        { v: "0012" },
        { v: "abc" },
      ]);
      assert.deepEqual(database.prepare("SELECT sql FROM sqlite_schema").all(), structure);
      assert.deepEqual(database.prepare("SELECT name FROM temp.sqlite_schema").all(), []);
      assert.throws(() => database.exec(accepted), /CHECK constraint failed: type_change_failure:/);
      database.exec("UPDATE t SET v = '12' WHERE v = '0012';");
      database.exec(fallback);
      assert.deepEqual(database.prepare("SELECT v FROM t ORDER BY rowid").all(), [
        { v: 12 },
        { v: 7 },
      ]);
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

const realBounds = [
  "-1.7976931348623157e308",
  "1.7976931348623157e308",
  "-1e999",
  "1e999",
  "4.9406564584124654e-324",
  "0.1",
];

const lossCases = [
  { exact: "-9223372036854775808", from: "INTEGER", lossy: ["9223372036854775807"], to: "REAL" },
  {
    exact: "'-9223372036854775808'",
    from: "TEXT",
    lossy: ["'0012'", "'9223372036854775808'"],
    to: "INTEGER",
  },
  {
    exact: "'0.5'",
    from: "TEXT COLLATE NOCASE",
    lossy: ["'1e2'", "'0.1'", "'1.0E+20'"],
    moreExact: ["'0.0'", "'1.0e+20'"],
    to: "REAL",
  },
  { exact: "x'302E35'", from: "BLOB", lossy: ["x'302E31'", "x'316532'"], to: "REAL" },
  {
    exact: "1.5",
    from: "REAL",
    lossy: realBounds,
    moreExact: ["-1.52587890625e-05", "1e20", "-0.0"],
    to: "TEXT",
  },
  { exact: "1.5", from: "REAL", lossy: ["0.1"], to: "BLOB" },
  { exact: "-9223372036854775808.0", from: "REAL", lossy: ["1.5", ...realBounds], to: "INTEGER" },
];

for (const { exact, from, lossy, moreExact = [], to } of lossCases) {
  test(`libSQL ${from} to ${to} checks exact loss`, { skip: engine.skip }, () =>
    engine.withMemory((database) => {
      const source = `CREATE TABLE t (id INTEGER PRIMARY KEY, v ${from}) WITHOUT ROWID, STRICT;`;
      const target = `CREATE TABLE t (id INTEGER PRIMARY KEY, v ${to}) WITHOUT ROWID, STRICT;`;
      const scriptFor = (loss: LossAnswer) => generate(source, target, undefined, loss);
      const query = (sql: string) => database.prepare(sql).all();
      const exec = (sql: string) => database.exec(sql);
      const guarded = scriptFor("guard");
      const accepted = scriptFor("accept_loss");
      for (const script of [guarded, accepted]) {
        assertReplay([source, script], target);
      }
      assert.doesNotMatch(accepted, /type_change_loss:/);

      exec(`${source} INSERT INTO t VALUES (1,${exact}), (2,NULL);`);
      const schema = query("SELECT sql FROM sqlite_schema");
      for (const input of lossy) {
        exec(`DELETE FROM t WHERE id=3; INSERT INTO t VALUES (3,${input});`);
        const rows = query("SELECT id, quote(v) AS v FROM t ORDER BY id");
        assert.throws(
          () => exec(guarded),
          {
            message: `CHECK constraint failed: type_change_loss: main.t.v would lose information converting to ${to}`,
          },
          input,
        );
        assert.deepEqual(query("SELECT sql FROM sqlite_schema"), schema);
        assert.deepEqual(query("SELECT id, quote(v) AS v FROM t ORDER BY id"), rows);
        assert.deepEqual(query("SELECT name FROM temp.sqlite_schema"), []);
      }

      // Accept the last lossy value, and check its result against the explicit cast.
      const expected = query(`SELECT id, quote(CAST(v AS ${to})) AS v FROM t ORDER BY id`);
      exec(accepted);
      assert.deepEqual(query("SELECT id, quote(v) AS v FROM t ORDER BY id"), expected);

      exec(`DROP TABLE t; ${source} INSERT INTO t VALUES (1,${exact}), (2,NULL);`);
      for (const [index, input] of moreExact.entries()) {
        exec(`INSERT INTO t VALUES (${index + 3},${input});`);
      }
      exec(guarded);
      assert.equal(query("SELECT id FROM t").length, 2 + moreExact.length);
    }),
  );
}

test(
  "static replay of RENAME COLUMN equals the declarations libSQL stores",
  { skip: engine.skip },
  () =>
    engine.withMemory((database) => {
      const files = [
        `CREATE TABLE t (a INTEGER PRIMARY KEY CHECK (a > 0), b REFERENCES t (a), g AS (a + 1),
          e F32_BLOB(3), UNIQUE (a, b));
        CREATE TABLE c (p REFERENCES t (a), FOREIGN KEY (p) REFERENCES t (a));
        CREATE INDEX i ON t (lower(a), b) WHERE a > 0;
        CREATE INDEX t_e ON t (libsql_vector_idx(e));
        CREATE VIEW v AS SELECT a, b FROM t WHERE t.a > 0 ORDER BY a;
        CREATE TRIGGER r AFTER UPDATE OF a ON t WHEN new.a > old.a BEGIN
          UPDATE t SET a = a WHERE a = new.a;
          INSERT INTO c (p) SELECT a FROM t;
        END;`,
        "ALTER TABLE t RENAME COLUMN a TO z; ALTER TABLE t RENAME e TO embedding;",
      ];
      for (const file of files) {
        database.exec(file);
      }
      const stored = database
        .prepare(
          `SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite%'
          AND name NOT LIKE '%\\_shadow%' ESCAPE '\\' ORDER BY rowid`,
        )
        .all()
        .map((row) => `${(row as { sql: string }).sql};`)
        .join("\n");
      assertReplay(files, stored);
      assert.match(stored, /libsql_vector_idx\(embedding\)/);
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
