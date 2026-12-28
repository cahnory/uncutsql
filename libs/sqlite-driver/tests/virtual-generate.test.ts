// Generated changes of virtual tables on node:sqlite 3.54.1 (ADR 0077, SQV-07): the rows they keep,
// the R*Tree copies they refuse, and inspection against replay after each.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationSource } from "@uncutsql/conformance";
import {
  diffStructures,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { DatabaseSchema, VirtualTableAnswer } from "@uncutsql/core";
import { dialect } from "@uncutsql/sqlite";

import { executor } from "../src/index.ts";

const model = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

/** The script between two schemas, and the answers each virtual table offered. */
const generate = async (from: string, to: string, answer: VirtualTableAnswer) => {
  const [before, after] = [await model(from), await model(to)];
  const pending = await Effect.runPromise(
    prepareMigrationDecisions(before, after, dialect.typeChange),
  );
  const offered = pending.decisions.map((item) => ("answers" in item ? item.answers : undefined));
  const { diff } = await Effect.runPromise(
    resolveMigrationDecisions(
      before,
      after,
      {
        ...pending,
        decisions: pending.decisions.map((item) => ({ ...item, resolution: { action: answer } })),
      },
      dialect.typeChange,
    ),
  );
  const sql = await Effect.runPromise(
    Effect.flatMap(
      dialect.lowerMigration(planDatabaseMigration(diff), before, after),
      dialect.encodeMigration,
    ),
  );
  return { offered, sql };
};

/** The model that the driver reads back after running the scripts in memory. */
const inspected = async (scripts: readonly string[]) => {
  const captured: DatabaseSchema[] = [];
  const failure = await Effect.runPromise(
    Effect.flip(
      executor.adopt!(
        "unused",
        scripts.map((up, index) =>
          migrationSource({ down: { reason: "none" }, id: index + 1, up }),
        ),
        (actual) => {
          captured.push(actual);
          return Effect.fail(new Error("captured"));
        },
        { tables: [] },
      ),
    ),
  );
  assert.ok(captured[0], failure.message);
  return captured[0];
};

const assertReplays = async (scripts: readonly string[]) => {
  const documents = await Effect.runPromise(Effect.forEach(scripts, dialect.parse));
  const replayed = await Effect.runPromise(
    dialect.toDatabaseSchema(dialect.combineSchemas!(documents)),
  );
  const diff = await Effect.runPromise(diffStructures(dialect, replayed, await inspected(scripts)));
  assert.deepEqual(diff.changes, []);
};

/** A database holding `from` and `seed`. */
const open = (from: string, seed: string) => {
  const database = new DatabaseSync(":memory:");
  database.exec(from);
  database.exec(seed);
  return database;
};

const rows = (database: DatabaseSync, sql: string) =>
  database
    .prepare(sql)
    .all()
    .map((row) => ({ ...row }));

/** Applies the change and checks it against replay; gives the database afterwards. */
const migrate = async (
  from: string,
  to: string,
  seed: string,
  answer: VirtualTableAnswer,
  fill = "",
) => {
  const { offered, sql } = await generate(from, to, answer);
  const script = fill ? sql.replace("-- Fill: write the data step here.", fill) : sql;
  const created = (await generate("", from, "drop")).sql;
  const database = open(created, seed);
  database.exec(script);
  await assertReplays([created, script]);
  return { database, offered, sql: script };
};

test("copy keeps the rowids, rows and matches of a changed fts5 table", async () => {
  const from = "CREATE VIRTUAL TABLE docs USING fts5(title, body);";
  const to =
    "CREATE VIRTUAL TABLE docs USING fts5(title, body, note, tokenize = 'porter ascii', prefix = '2');";
  const seed =
    "INSERT INTO docs (rowid, title, body) VALUES (7, 'a', 'running fast'), (9, 'b', NULL);";
  const { database, offered, sql } = await migrate(from, to, seed, "copy");
  assert.deepEqual(offered, [["drop", "drop_if_empty", "migrate", "copy"]]);
  assert.match(sql, /Settings written by FTS commands return to their defaults/);
  assert.deepEqual(rows(database, "SELECT rowid AS id, * FROM docs ORDER BY rowid"), [
    { body: "running fast", id: 7, note: null, title: "a" },
    { body: null, id: 9, note: null, title: "b" },
  ]);
  assert.deepEqual(rows(database, "SELECT rowid AS id FROM docs WHERE docs MATCH 'run'"), [
    { id: 7 },
  ]);
  database.close();
});

test("copy keeps the languageid of an fts4 table, and the rows of fts3 and geopoly", async () => {
  const shape = "[[0,0],[1,0],[0,1],[0,0]]";
  for (const [from, to, seed, query] of [
    [
      "CREATE VIRTUAL TABLE t USING fts4(a, languageid=lang);",
      "CREATE VIRTUAL TABLE t USING fts4(a, b, languageid=lang, prefix=2);",
      "INSERT INTO t (docid, a, lang) VALUES (3, 'x', 5);",
      "SELECT docid, a, lang FROM t WHERE t MATCH 'x' AND lang = 5",
    ],
    [
      "CREATE VIRTUAL TABLE t USING fts3(a);",
      "CREATE VIRTUAL TABLE t USING fts5(a);",
      "INSERT INTO t (rowid, a) VALUES (3, 'x');",
      "SELECT rowid AS id, a FROM t",
    ],
    [
      "CREATE VIRTUAL TABLE t USING geopoly(a);",
      "CREATE VIRTUAL TABLE t USING geopoly(a, b);",
      `INSERT INTO t (rowid, _shape, a) VALUES (3, '${shape}', 'x');`,
      "SELECT rowid AS id, hex(_shape) AS shape, a FROM t",
    ],
  ] as const) {
    const old = open(from, seed);
    const expected = rows(old, query);
    old.close();
    const { database } = await migrate(from, to, seed, "copy");
    assert.deepEqual(rows(database, query), expected, from);
    database.close();
  }
});

const tree = (module: "rtree" | "rtree_i32", auxiliary = "") =>
  `CREATE VIRTUAL TABLE boxes USING ${module}(id, x0, x1${auxiliary});`;

test("an R*Tree copy that converts nothing applies, without a guard for the same kind", async () => {
  const seed = "INSERT INTO boxes VALUES (4, 1, 2);";
  const same = await migrate(tree("rtree"), tree("rtree", ", +label"), seed, "copy");
  assert.doesNotMatch(same.sql, /__uncutsql_fit_guard/);
  assert.doesNotMatch(same.sql, /Settings written/);
  same.database.close();
  const { database, sql } = await migrate(tree("rtree"), tree("rtree_i32"), seed, "copy");
  assert.match(sql, /__uncutsql_fit_guard/);
  assert.deepEqual(rows(database, "SELECT * FROM boxes"), [{ id: 4, x0: 1, x1: 2 }]);
  database.close();
});

test("an R*Tree copy that would convert a value aborts and changes nothing", async () => {
  for (const [from, to, seed] of [
    [tree("rtree"), tree("rtree_i32"), "INSERT INTO boxes VALUES (1, 0.5, 2);"],
    [tree("rtree_i32"), tree("rtree"), "INSERT INTO boxes VALUES (1, 16777217, 16777219);"],
    // An auxiliary column that becomes a coordinate, with a text that an affinity would convert.
    [
      "CREATE VIRTUAL TABLE boxes USING rtree(id, x0, x1, +y0, +y1);",
      "CREATE VIRTUAL TABLE boxes USING rtree(id, x0, x1, y0, y1);",
      "INSERT INTO boxes VALUES (1, 0, 1, '2', 3);",
    ],
  ] as const) {
    const { sql } = await generate(from, to, "copy");
    const database = open(from, seed);
    const state = () => [
      rows(database, "SELECT name, sql FROM sqlite_schema ORDER BY name"),
      rows(database, "SELECT * FROM boxes"),
    ];
    const before = state();
    assert.throws(() => database.exec(sql), /CHECK constraint failed: fit:/);
    assert.equal(database.isTransaction, false);
    assert.deepEqual(state(), before);
    database.close();
  }
});

test("copy is offered only when it loses nothing", async () => {
  for (const [from, to] of [
    ["fts5(a, b)", "fts5(a)"],
    ["fts5(a, locale = 1)", "fts5(a, locale = 1, prefix = '2')"],
    ["fts5(a, content = '')", "fts5(a)"],
    ["fts5(a)", "fts5(a, content = '')"],
    ["fts5(a)", "nomod(a)"],
    ["nomod(a)", "nomod(b)"],
    ["geopoly(a HIDDEN)", "geopoly(a HIDDEN, b)"],
    ["rtree(id, x0, x1)", "rtree(id, x0, x1, y0, y1)"],
    ["rtree(id, x0, x1)", "rtree(other, x0, x1, +id)"],
    ["fts5(id, x0, x1)", "rtree(id, x0, x1)"],
    ["fts4(a, languageid=l)", "fts4(a)"],
  ]) {
    const { offered } = await generate(
      `CREATE VIRTUAL TABLE t USING ${from};`,
      `CREATE VIRTUAL TABLE t USING ${to};`,
      "drop",
    );
    assert.equal(offered[0]!.includes("copy"), false, `${from} to ${to}`);
  }
});

test("drop, drop_if_empty and migrate of a changed fts5 table", async () => {
  const from = "CREATE VIRTUAL TABLE docs USING fts5(body);";
  const to = "CREATE VIRTUAL TABLE docs USING fts5(text);";
  const seed = "INSERT INTO docs (rowid, body) VALUES (5, 'kept');";

  const dropped = await migrate(from, to, seed, "drop");
  assert.deepEqual(rows(dropped.database, "SELECT * FROM docs"), []);
  dropped.database.close();

  const { sql } = await generate(from, to, "drop_if_empty");
  const full = open(from, seed);
  assert.throws(() => full.exec(sql), /CHECK constraint failed: drop_if_empty/);
  full.close();
  (await migrate(from, to, "", "drop_if_empty")).database.close();

  const filled = await migrate(
    from,
    to,
    seed,
    "migrate",
    "INSERT INTO docs (rowid, text) SELECT rowid, body FROM __uncutsql_old_docs;",
  );
  assert.match(filled.sql, /-- table main\.docs|-- table main\.__uncutsql_old_docs/);
  assert.deepEqual(rows(filled.database, "SELECT rowid AS id, * FROM docs"), [
    { id: 5, text: "kept" },
  ]);
  filled.database.close();
});

test("a migrated table is read by the fill under its own or a temporary name", async () => {
  // A virtual table takes the name of a migrated ordinary table.
  const ordinary = await migrate(
    "CREATE TABLE docs (body TEXT);",
    "CREATE VIRTUAL TABLE docs USING fts5(body);",
    "INSERT INTO docs VALUES ('kept');",
    "migrate",
    "INSERT INTO docs (body) SELECT body FROM __uncutsql_old_docs;",
  );
  assert.deepEqual(rows(ordinary.database, "SELECT body FROM docs"), [{ body: "kept" }]);
  ordinary.database.close();

  // A removed virtual table keeps its name until contract.
  const removed = await migrate(
    "CREATE VIRTUAL TABLE docs USING fts5(body);",
    "CREATE TABLE plain (body TEXT);",
    "INSERT INTO docs VALUES ('kept');",
    "migrate",
    "INSERT INTO plain SELECT body FROM docs;",
  );
  assert.deepEqual(rows(removed.database, "SELECT body FROM plain"), [{ body: "kept" }]);
  removed.database.close();
});

test("drop, drop_if_empty and migrate of a changed R*Tree table", async () => {
  const from = tree("rtree");
  const to = tree("rtree", ", y0, y1");
  const seed = "INSERT INTO boxes VALUES (4, 1, 2);";

  const dropped = await migrate(from, to, seed, "drop");
  assert.deepEqual(rows(dropped.database, "SELECT * FROM boxes"), []);
  dropped.database.close();

  (await migrate(from, to, "", "drop_if_empty")).database.close();
  const { sql } = await generate(from, to, "drop_if_empty");
  const full = open(from, seed);
  assert.throws(() => full.exec(sql), /CHECK constraint failed: drop_if_empty/);
  full.close();

  const filled = await migrate(
    from,
    to,
    seed,
    "migrate",
    "INSERT INTO boxes (id, x0, x1, y0, y1) SELECT id, x0, x1, 0, 0 FROM __uncutsql_old_boxes;",
  );
  assert.deepEqual(rows(filled.database, "SELECT * FROM boxes"), [
    { id: 4, x0: 1, x1: 2, y0: 0, y1: 0 },
  ]);
  filled.database.close();
});

test("new external content is created once its source exists, and never rebuilt for migrate", async () => {
  // A source that contract rebuilds keeps the table in contract.
  for (const [constraint, phase] of [
    ["", "expand"],
    [" NOT NULL", "contract"],
  ] as const) {
    const { database, sql } = await migrate(
      "CREATE VIRTUAL TABLE docs USING fts5(body);",
      `CREATE TABLE plain (body TEXT${constraint}); CREATE VIRTUAL TABLE docs USING fts5(body, content = 'plain');`,
      "INSERT INTO docs VALUES ('kept');",
      "migrate",
      "INSERT INTO plain SELECT body FROM __uncutsql_old_docs;",
    );
    assert.doesNotMatch(sql, /'rebuild'/);
    const created = sql.search(/CREATE VIRTUAL TABLE/);
    assert.equal(created < sql.indexOf("-- Contract") ? "expand" : "contract", phase, sql);
    assert.deepEqual(rows(database, "SELECT body FROM plain"), [{ body: "kept" }]);
    database.close();
  }
});

test("an unknown module's creation and drop are written as recorded and replay", async () => {
  const table = "CREATE VIRTUAL TABLE t USING nomod(a, b = 'c d');";
  const create = (await generate("", table, "drop")).sql;
  const drop = (await generate(table, "", "drop")).sql;
  assert.match(create, /CREATE VIRTUAL TABLE "main"\."t" USING nomod\(a, b = 'c d'\);/);
  assert.match(drop, /DROP TABLE "main"\."t";/);
  for (const [scripts, target] of [
    [[create], table],
    [[create, drop], ""],
  ] as const) {
    const documents = await Effect.runPromise(Effect.forEach(scripts, dialect.parse));
    const replayed = await Effect.runPromise(
      dialect.toDatabaseSchema(dialect.combineSchemas!(documents)),
    );
    const diff = await Effect.runPromise(diffStructures(dialect, await model(target), replayed));
    assert.deepEqual(diff.changes, []);
  }
});

test("an unknown module cannot be renamed out of the way of its replacement", async () => {
  await assert.rejects(
    generate(
      "CREATE VIRTUAL TABLE t USING nomod(a);",
      "CREATE VIRTUAL TABLE t USING nomod(b);",
      "migrate",
    ),
    /cannot be renamed out of the way/,
  );
  await assert.rejects(
    generate(
      "CREATE VIRTUAL TABLE t USING fts5(a); CREATE TABLE __uncutsql_old_t (a);",
      "CREATE VIRTUAL TABLE t USING fts5(b); CREATE TABLE __uncutsql_old_t (a);",
      "migrate",
    ),
    /already exists/,
  );
});
