// referencedRebuild "closure" (ADR 0016 Decision 2): a rebuilt table is rebuilt with every table
// that references it, through temporary names, with foreign keys on and no envelope pragma.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { planDatabaseMigration } from "@uncutsql/core";

import { schema, sqliteLowering, toDatabaseSchema } from "../src/index.ts";
import type { MigrationPlanError, SqliteLowering } from "../src/index.ts";
import { diffSchemas } from "./workflow.ts";

const closure = sqliteLowering({ referencedRebuild: "closure" });
const batch = sqliteLowering({
  abortStatement: "INSERT",
  envelope: "none",
  referencedRebuild: "closure",
  scratchSchema: "main",
});

const parse = (sql: string) => Effect.runSync(schema.decode(sql));
const plan = (lowering: SqliteLowering, before: string, after: string) =>
  Effect.flatMap(diffSchemas(parse(before), parse(after)), (diff) =>
    lowering.lowerMigration(
      planDatabaseMigration(diff),
      Effect.runSync(toDatabaseSchema(parse(before))),
      Effect.runSync(toDatabaseSchema(parse(after))),
    ),
  );
const script = (lowering: SqliteLowering, before: string, after: string) =>
  Effect.runSync(Effect.flatMap(plan(lowering, before, after), lowering.encodeMigration));

/** Runs the script on `before` holding `rows`, with foreign keys on; returns the database. */
const run = (lowering: SqliteLowering, before: string, after: string, rows: string) => {
  const sql = script(lowering, before, after);
  assert.doesNotMatch(sql, /PRAGMA foreign_keys/);
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys=ON");
  database.exec(before);
  database.exec(rows);
  database.exec(lowering === batch ? `BEGIN;\n${sql}\nCOMMIT;` : sql);
  assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
  assert.deepEqual(
    database
      .prepare(
        "SELECT name FROM sqlite_schema WHERE name LIKE '__uncutsql%' UNION ALL SELECT name FROM temp.sqlite_schema",
      )
      .all(),
    [],
  );
  return { database, sql };
};
const all = (database: DatabaseSync, sql: string) =>
  database
    .prepare(sql)
    .all()
    .map((row) => ({ ...row }));
const targets = (database: DatabaseSync, table: string) =>
  all(database, `SELECT "table", "from", on_delete FROM pragma_foreign_key_list('${table}')`);

const parentBefore = [
  "CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT)",
  "CREATE TABLE c_cascade (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id) ON DELETE CASCADE)",
  "CREATE TABLE c_null (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id) ON DELETE SET NULL)",
  "CREATE TABLE c_none (id INTEGER PRIMARY KEY, parent_id INTEGER, FOREIGN KEY (parent_id) REFERENCES parent(id))",
  "CREATE INDEX c_none_parent ON c_none (parent_id)",
  "CREATE TABLE log (id INTEGER)",
  "CREATE TRIGGER c_none_log AFTER INSERT ON c_none BEGIN INSERT INTO log VALUES (new.id); END",
  "CREATE VIEW links AS SELECT c_none.id, parent.name FROM c_none JOIN parent ON parent.id = c_none.parent_id",
].join(";\n");
const parentRows = [
  "INSERT INTO parent VALUES (1, 'a'), (2, 'b')",
  "INSERT INTO c_cascade VALUES (10, 1), (11, 2)",
  "INSERT INTO c_null VALUES (20, 1), (21, 2)",
  "INSERT INTO c_none VALUES (30, 1), (31, 2)",
].join(";\n");

for (const [label, lowering] of [
  ["transaction envelope", closure],
  ["envelope none, main scratch, plain INSERT", batch],
] as const) {
  test(`closure (${label}): a child rebuild keeps its rows and links`, () => {
    const before =
      "CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id), note TEXT)";
    const after =
      "CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id), note INTEGER)";
    const { database, sql } = run(
      lowering,
      before,
      after,
      "INSERT INTO parent VALUES (1); INSERT INTO child VALUES (5, 1, '7')",
    );
    try {
      assert.doesNotMatch(sql, /DROP TABLE "main"\."parent"/);
      assert.match(sql, /-- WARNING: .*\["main","child"\]/);
      assert.deepEqual(all(database, "SELECT * FROM child"), [{ id: 5, note: 7, parent_id: 1 }]);
      assert.deepEqual(targets(database, "child"), [
        { from: "parent_id", on_delete: "NO ACTION", table: "parent" },
      ]);
    } finally {
      database.close();
    }
  });

  test(`closure (${label}): a parent rebuild keeps CASCADE, SET NULL and NO ACTION children`, () => {
    const after = parentBefore.replace("name TEXT)", "name TEXT NOT NULL)");
    const { database, sql } = run(lowering, parentBefore, after, parentRows);
    try {
      const warned = sql.split("\n").filter((line) => line.startsWith("-- WARNING:"));
      for (const table of ["parent", "c_cascade", "c_null", "c_none"]) {
        assert.ok(
          warned.some((line) => line.includes(`["main","${table}"]`)),
          table,
        );
      }
      // Replacements reference temporary names; drops are children first, renames parents first.
      assert.match(
        sql,
        /CREATE TABLE "main"\."__uncutsql_rebuild\w*" \(.*REFERENCES "__uncutsql_rebuild/,
      );
      const order = (pattern: RegExp) =>
        sql.split("\n").flatMap((line) => line.match(pattern)?.[1] ?? []);
      const drops = order(/^DROP TABLE "main"\."(\w+)";$/).filter((name) => !name.startsWith("__"));
      assert.equal(drops.length, 4);
      assert.equal(drops.at(-1), "parent");
      assert.equal(order(/^ALTER TABLE .* RENAME TO "(\w+)";$/)[0], "parent");
      assert.deepEqual(all(database, "SELECT * FROM parent"), [
        { id: 1, name: "a" },
        { id: 2, name: "b" },
      ]);
      for (const [table, action] of [
        ["c_cascade", "CASCADE"],
        ["c_null", "SET NULL"],
        ["c_none", "NO ACTION"],
      ] as const) {
        assert.deepEqual(
          all(database, `SELECT parent_id FROM ${table} ORDER BY id`),
          [{ parent_id: 1 }, { parent_id: 2 }],
          table,
        );
        assert.deepEqual(targets(database, table), [
          { from: "parent_id", on_delete: action, table: "parent" },
        ]);
      }
      // Index, trigger and view of the closure are re-created.
      assert.deepEqual(
        all(database, "SELECT type, name FROM sqlite_schema WHERE type <> 'table' ORDER BY name"),
        [
          { name: "c_none_log", type: "trigger" },
          { name: "c_none_parent", type: "index" },
          { name: "links", type: "view" },
        ],
      );
      database.exec("INSERT INTO c_none VALUES (32, 1)");
      // The setup rows fired the trigger; the row copy did not.
      assert.deepEqual(all(database, "SELECT id FROM log"), [{ id: 30 }, { id: 31 }, { id: 32 }]);
      assert.equal(all(database, "SELECT * FROM links").length, 3);
      assert.throws(() => database.exec("INSERT INTO c_none VALUES (33, 9)"), /FOREIGN KEY/);
    } finally {
      database.close();
    }
  });

  test(`closure (${label}): a self-referencing table keeps its links`, () => {
    const before =
      "CREATE TABLE node (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES node(id) ON DELETE CASCADE, label TEXT)";
    const after = before.replace("label TEXT)", "label TEXT NOT NULL)");
    const { database, sql } = run(
      lowering,
      before,
      after,
      "INSERT INTO node VALUES (1, NULL, 'root'), (2, 1, 'a'), (3, 2, 'b')",
    );
    try {
      assert.match(sql, /"__uncutsql_rebuild" \(.*REFERENCES "__uncutsql_rebuild" \(/);
      assert.deepEqual(all(database, "SELECT id, parent_id FROM node ORDER BY id"), [
        { id: 1, parent_id: null },
        { id: 2, parent_id: 1 },
        { id: 3, parent_id: 2 },
      ]);
      assert.deepEqual(targets(database, "node"), [
        { from: "parent_id", on_delete: "CASCADE", table: "node" },
      ]);
    } finally {
      database.close();
    }
  });

  test(`closure (${label}): a grandchild is rebuilt with its parent and grandparent`, () => {
    const before = [
      "CREATE TABLE a (id INTEGER PRIMARY KEY, name TEXT)",
      "CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a(id) ON DELETE CASCADE)",
      "CREATE TABLE c (id INTEGER PRIMARY KEY, b_id INTEGER REFERENCES b(id) ON DELETE CASCADE)",
    ].join(";\n");
    const after = before.replace("name TEXT)", "name TEXT NOT NULL)");
    const { database, sql } = run(
      lowering,
      before,
      after,
      "INSERT INTO a VALUES (1, 'x'); INSERT INTO b VALUES (2, 1); INSERT INTO c VALUES (3, 2)",
    );
    try {
      assert.match(sql, /\["main","c"\]/);
      assert.deepEqual(all(database, "SELECT * FROM c"), [{ b_id: 2, id: 3 }]);
      assert.deepEqual(all(database, "SELECT * FROM b"), [{ a_id: 1, id: 2 }]);
      assert.deepEqual(targets(database, "c"), [
        { from: "b_id", on_delete: "CASCADE", table: "b" },
      ]);
    } finally {
      database.close();
    }
  });
}

test("closure refuses a cycle between distinct tables with ForeignKeyCycle", () => {
  const before = [
    "CREATE TABLE a (id INTEGER PRIMARY KEY, b_id INTEGER REFERENCES b(id), name TEXT)",
    "CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a(id))",
    "CREATE TABLE d (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a(id))",
  ].join(";\n");
  const after = before.replace("name TEXT)", "name TEXT NOT NULL)");
  const error = Effect.runSync(Effect.flip(plan(closure, before, after))) as MigrationPlanError;
  assert.equal(error._tag, "MigrationPlanError");
  assert.deepEqual(
    error.diagnostics.map((item) => [item.code, item.table.name]),
    [
      ["ForeignKeyCycle", "a"],
      ["ForeignKeyCycle", "b"],
    ],
  );
});

test("closure reports a closure table whose rows cannot be copied", () => {
  // Every rowid alias of the unchanged child is shadowed by a column.
  const before =
    "CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE child (rowid TEXT, _rowid_ TEXT, oid TEXT REFERENCES parent(id))";
  const after = before.replace("name TEXT)", "name TEXT NOT NULL)");
  const error = Effect.runSync(Effect.flip(plan(closure, before, after))) as MigrationPlanError;
  assert.deepEqual(
    error.diagnostics.map((item) => [item.code, item.table.name]),
    [["UnsupportedRowCopy", "child"]],
  );
});

test("envelope none is accepted with the closure strategy", () => {
  assert.doesNotThrow(() => sqliteLowering({ envelope: "none", referencedRebuild: "closure" }));
});
