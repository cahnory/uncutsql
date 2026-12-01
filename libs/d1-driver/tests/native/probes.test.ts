// The local facts D1-1 to D1-17 of ADR 0016 as assertions, on the pinned Miniflare. When the pin
// moves, a failing check names the fact that changed. D1-6, D1-13 and D1-14 are documentation and
// remote facts: the local probes have nothing to assert for them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

import { batch, failureOf, local, pinnedMiniflare, rows, skip } from "./harness.ts";
import type { ProbeDatabase } from "./harness.ts";

const tableNames = async (db: ProbeDatabase) =>
  (await rows(db, "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")).map(
    (row) => row.name,
  );

test(`the installed miniflare is the pinned ${pinnedMiniflare}`, { skip }, () => {
  const require = createRequire(import.meta.url);
  const manifest = JSON.parse(readFileSync(require.resolve("miniflare/package.json"), "utf8"));
  assert.equal(manifest.version, pinnedMiniflare);
});

// ---------------------------------------------------------------------------
// Transactions and pragmas

const transactionControl = ["BEGIN", "BEGIN IMMEDIATE", "COMMIT", "SAVEPOINT s", "ROLLBACK", "END"];

local(
  "D1-1: transaction control is refused through batch, exec and prepare().run()",
  async (db) => {
    for (const sql of transactionControl) {
      for (const call of [
        () => batch(db, [sql]),
        () => db.exec(sql),
        () => db.prepare(sql).run(),
      ]) {
        assert.match(await failureOf(call()), /state\.storage\.transaction\(\)/, sql);
      }
    }
  },
);

local("D1-3: foreign_keys=OFF has no effect; defer_foreign_keys lasts one request", async (db) => {
  const [, inBatch] = await batch(db, ["PRAGMA foreign_keys=OFF", "PRAGMA foreign_keys"]);
  assert.deepEqual(inBatch!.results, [{ foreign_keys: 1 }]);
  await db.exec("PRAGMA foreign_keys=OFF");
  assert.deepEqual(await rows(db, "PRAGMA foreign_keys"), [{ foreign_keys: 1 }]);
  const [, deferred] = await batch(db, [
    "PRAGMA defer_foreign_keys=ON",
    "PRAGMA defer_foreign_keys",
  ]);
  assert.deepEqual(deferred!.results, [{ defer_foreign_keys: 1 }]);
  assert.deepEqual(await rows(db, "PRAGMA defer_foreign_keys"), [{ defer_foreign_keys: 0 }]);
});

// ---------------------------------------------------------------------------
// Batches and statements

local("D1-4: a failing batch leaves none of its changes", async (db) => {
  await failureOf(
    batch(db, ["CREATE TABLE t (a)", "INSERT INTO t VALUES (1)", "INSERT INTO missing VALUES (1)"]),
  );
  assert.ok(!(await tableNames(db)).includes("t"));
});

local("D1-5: a failing exec rolls back and names line 1 and the first statement", async (db) => {
  const message = await failureOf(
    db.exec("CREATE TABLE e (a)\nINSERT INTO e VALUES (1)\nINSERT INTO missing VALUES (1)"),
  );
  assert.match(message, /line 1/);
  assert.match(message, /CREATE TABLE e \(a\)/);
  assert.ok(!(await tableNames(db)).includes("e"));
});

local("D1-7: a 150,000-byte statement is too big; a batch of 2,000 statements runs", async (db) => {
  const long = `SELECT '${"x".repeat(150_000)}'`;
  assert.match(await failureOf(db.prepare(long).all()), /statement too long: SQLITE_TOOBIG/);
  await db.exec("CREATE TABLE n (a)");
  const statements = Array.from({ length: 2_000 }, (_, index) => `INSERT INTO n VALUES (${index})`);
  await batch(db, statements);
  assert.deepEqual(await rows(db, "SELECT count(*) AS count FROM n"), [{ count: 2_000 }]);
});

local("D1-8: leading comment lines run; comment-only text is no statement", async (db) => {
  await db.prepare("-- Migration header\n-- second line\nCREATE TABLE h1 (a)").run();
  assert.ok((await tableNames(db)).includes("h1"));
  const empty = /SQL code did not contain a statement/;
  assert.match(await failureOf(db.prepare("-- only a comment\n-- and another").run()), empty);
  assert.match(await failureOf(db.prepare("CREATE TABLE h3 (a); -- done").run()), empty);
  assert.ok(!(await tableNames(db)).includes("h3"));
  await failureOf(db.exec("-- header\nCREATE TABLE h4 (a)"));
  assert.ok(!(await tableNames(db)).includes("h4"));
});

// ---------------------------------------------------------------------------
// Schema objects and functions

local("D1-9: temp tables are not authorized; temp.sqlite_schema reads empty", async (db) => {
  assert.match(
    await failureOf(db.prepare("CREATE TABLE temp.g (a)").run()),
    /not authorized: SQLITE_AUTH/,
  );
  assert.deepEqual(await rows(db, "SELECT name FROM temp.sqlite_schema"), []);
});

local(
  "D1-10: INSERT OR ROLLBACK ends in an internal error; a CHECK failure is clean",
  async (db, output) => {
    await db.exec("CREATE TABLE g (v INTEGER CHECK (v = 0))");
    assert.match(
      await failureOf(batch(db, ["CREATE TABLE r1 (a)", "INSERT OR ROLLBACK INTO g VALUES (1)"])),
      /internal error; reference = /,
    );
    assert.match(output.text(), /no such savepoint: _cf_sync_savepoint_0/);
    assert.ok(!(await tableNames(db)).includes("r1"));
    assert.match(
      await failureOf(batch(db, ["CREATE TABLE r2 (a)", "INSERT INTO g VALUES (1)"])),
      /CHECK constraint failed: v = 0/,
    );
    assert.ok(!(await tableNames(db)).includes("r2"));
  },
);

local("D1-11: _cf_ and sqlite_ names are reserved; __uncutsql_migrations is not", async (db) => {
  // `_cf_METADATA` appears once the database has served a first request.
  assert.deepEqual(await tableNames(db), []);
  assert.deepEqual(await tableNames(db), ["_cf_METADATA"]);
  assert.match(await failureOf(db.prepare("CREATE TABLE _cf_probe (a)").run()), /SQLITE_AUTH/);
  assert.match(
    await failureOf(db.prepare("CREATE TABLE sqlite_probe (a)").run()),
    /object name reserved for internal use/,
  );
  await db.prepare("CREATE TABLE __uncutsql_migrations (id INTEGER PRIMARY KEY)").run();
  assert.ok((await tableNames(db)).includes("__uncutsql_migrations"));
});

local(
  "D1-12: version and compile options are not authorized; foreign-key checks are",
  async (db) => {
    assert.match(await failureOf(db.prepare("SELECT sqlite_version()").all()), /not authorized/);
    assert.match(await failureOf(db.prepare("PRAGMA compile_options").all()), /not authorized/);
    await db.exec("CREATE TABLE s (id INTEGER PRIMARY KEY AUTOINCREMENT, a)");
    await db.prepare("INSERT INTO s (a) VALUES (1)").run();
    assert.deepEqual(await rows(db, "SELECT * FROM pragma_foreign_key_check(NULL, 'main')"), []);
    assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
    assert.ok((await rows(db, "SELECT name FROM sqlite_schema")).length > 0);
    await db.prepare("UPDATE sqlite_sequence SET seq = 10 WHERE name = 's'").run();
    assert.deepEqual(await rows(db, "SELECT seq FROM sqlite_sequence WHERE name = 's'"), [
      { seq: 10 },
    ]);
  },
);

// ---------------------------------------------------------------------------
// The SQLite rebuild on D1

local("D1-15: SQLite's scripts fail on their envelope, temp guard and OR ROLLBACK", async (db) => {
  await db.exec("CREATE TABLE t (a)");
  // The envelope (D1-1), the guard table in temp (D1-9), the OR ROLLBACK guard (D1-10).
  assert.match(
    await failureOf(batch(db, ["BEGIN", "ALTER TABLE t ADD COLUMN b", "COMMIT"])),
    /state\.storage\.transaction\(\)/,
  );
  assert.match(
    await failureOf(batch(db, ['CREATE TABLE temp."__uncutsql_migration_guard" (ok)'])),
    /not authorized/,
  );
  assert.match(
    await failureOf(
      batch(db, [
        'CREATE TABLE "__uncutsql_migration_guard" (ok INTEGER NOT NULL CHECK (ok))',
        'INSERT OR ROLLBACK INTO "__uncutsql_migration_guard" (ok) VALUES (0)',
      ]),
    ),
    /internal error/,
  );
  // An ADD COLUMN script runs once its envelope is removed.
  await batch(db, ["ALTER TABLE t ADD COLUMN b"]);
  assert.deepEqual(
    (await rows(db, "SELECT name FROM pragma_table_info('t')")).map((row) => row.name),
    ["a", "b"],
  );
});

type Action = "CASCADE" | "NO ACTION" | "RESTRICT" | "SET NULL";

const parentAndChild = async (db: ProbeDatabase, action: Action | undefined, children = 2) => {
  const onDelete = action === undefined ? "" : ` ON DELETE ${action}`;
  await batch(db, [
    "CREATE TABLE p (id INTEGER PRIMARY KEY, v TEXT)",
    `CREATE TABLE c (id INTEGER PRIMARY KEY, p_id INTEGER REFERENCES p (id)${onDelete})`,
    "INSERT INTO p VALUES (1, 'a'), (2, 'b')",
    ...Array.from(
      { length: children },
      (_, index) => `INSERT INTO c VALUES (${index + 1}, ${index + 1})`,
    ),
  ]);
};

/** SQLite's rebuild body for `p`, with the guard table in `main` and no envelope (D1-16). */
const parentRebuild = [
  "CREATE TABLE \"__uncutsql_new_p\" (id INTEGER PRIMARY KEY, v TEXT NOT NULL DEFAULT '')",
  'INSERT INTO "__uncutsql_new_p" (id, v) SELECT id, v FROM "p"',
  'DROP TABLE "p"',
  'ALTER TABLE "__uncutsql_new_p" RENAME TO "p"',
];

const childRows = (db: ProbeDatabase) => rows(db, "SELECT id, p_id FROM c ORDER BY id");

const d1_16: readonly {
  action: Action | undefined;
  label: string;
  outcome: "deleted" | "fails" | "nulled";
}[] = [
  { action: "CASCADE", label: "CASCADE", outcome: "deleted" },
  { action: "SET NULL", label: "SET NULL", outcome: "nulled" },
  { action: undefined, label: "NO ACTION (implicit)", outcome: "fails" },
  { action: "RESTRICT", label: "RESTRICT", outcome: "fails" },
];

for (const { action, label, outcome } of d1_16) {
  for (const deferred of [false, true]) {
    local(
      `D1-16: rebuilding parent p with ON DELETE ${label}${deferred ? ", defer_foreign_keys=ON" : ""}`,
      async (db) => {
        await parentAndChild(db, action);
        const statements = deferred
          ? ["PRAGMA defer_foreign_keys=ON", ...parentRebuild]
          : parentRebuild;
        if (outcome === "fails") {
          const message = await failureOf(batch(db, statements));
          assert.match(
            message,
            deferred
              ? /Durable Object was reset and rolled back[\s\S]*constraints were violated/
              : /FOREIGN KEY constraint failed/,
          );
          assert.deepEqual(await childRows(db), [
            { id: 1, p_id: 1 },
            { id: 2, p_id: 2 },
          ]);
          return;
        }
        await batch(db, statements);
        assert.deepEqual(
          await childRows(db),
          outcome === "deleted"
            ? []
            : [
                { id: 1, p_id: null },
                { id: 2, p_id: null },
              ],
        );
      },
    );
  }
}

local("D1-16: a parent with no child rows, and a child alone, rebuild cleanly", async (db) => {
  await parentAndChild(db, undefined, 0);
  await batch(db, parentRebuild);
  await batch(db, ["INSERT INTO c VALUES (1, 1), (2, 2)"]);
  await batch(db, [
    'CREATE TABLE "__uncutsql_new_c" (id INTEGER PRIMARY KEY, p_id INTEGER REFERENCES p (id), w)',
    'INSERT INTO "__uncutsql_new_c" (id, p_id) SELECT id, p_id FROM "c"',
    'DROP TABLE "c"',
    'ALTER TABLE "__uncutsql_new_c" RENAME TO "c"',
  ]);
  assert.deepEqual(await childRows(db), [
    { id: 1, p_id: 1 },
    { id: 2, p_id: 2 },
  ]);
});

local("D1-16: a self-referencing table with CASCADE keeps one row of three", async (db) => {
  await batch(db, [
    "CREATE TABLE s (id INTEGER PRIMARY KEY, up INTEGER REFERENCES s (id) ON DELETE CASCADE)",
    "INSERT INTO s VALUES (1, NULL), (2, 1), (3, 2)",
  ]);
  await batch(db, [
    'CREATE TABLE "__uncutsql_new_s" (id INTEGER PRIMARY KEY, up INTEGER REFERENCES s (id) ON DELETE CASCADE, w)',
    'INSERT INTO "__uncutsql_new_s" (id, up) SELECT id, up FROM "s"',
    'DROP TABLE "s"',
    'ALTER TABLE "__uncutsql_new_s" RENAME TO "s"',
  ]);
  assert.equal((await rows(db, "SELECT id FROM s")).length, 1);
});

// ---------------------------------------------------------------------------
// D1-17: the closure

const closure = [
  "CREATE TABLE \"__p\" (id INTEGER PRIMARY KEY, v TEXT NOT NULL DEFAULT '')",
  'INSERT INTO "__p" (id, v) SELECT id, v FROM "p"',
  null, // the child's replacement, per action
  'INSERT INTO "__c" (id, p_id) SELECT id, p_id FROM "c"',
  'DROP TABLE "c"',
  'DROP TABLE "p"',
  'ALTER TABLE "__p" RENAME TO "p"',
  'ALTER TABLE "__c" RENAME TO "c"',
];

for (const action of ["CASCADE", "SET NULL", "NO ACTION"] as const) {
  local(
    `D1-17: the closure keeps every child row and link with ON DELETE ${action}`,
    async (db) => {
      await parentAndChild(db, action);
      await batch(
        db,
        closure.map(
          (sql) =>
            sql ??
            `CREATE TABLE "__c" (id INTEGER PRIMARY KEY, p_id INTEGER REFERENCES "__p" (id) ON DELETE ${action})`,
        ),
      );
      assert.deepEqual(await childRows(db), [
        { id: 1, p_id: 1 },
        { id: 2, p_id: 2 },
      ]);
      const [child] = await rows(db, "SELECT sql FROM sqlite_schema WHERE name = 'c'");
      assert.match(String(child!.sql), /^CREATE TABLE "c" \(.*REFERENCES "p" \(id\)/);
      assert.deepEqual(await rows(db, "PRAGMA foreign_key_check"), []);
    },
  );

  local(`D1-17: a self-referencing table keeps its rows with ON DELETE ${action}`, async (db) => {
    await batch(db, [
      `CREATE TABLE s (id INTEGER PRIMARY KEY, up INTEGER REFERENCES s (id) ON DELETE ${action})`,
      "INSERT INTO s VALUES (1, NULL), (2, 1), (3, 2)",
    ]);
    await batch(db, [
      `CREATE TABLE "__s" (id INTEGER PRIMARY KEY, up INTEGER REFERENCES "__s" (id) ON DELETE ${action}, w)`,
      'INSERT INTO "__s" (id, up) SELECT id, up FROM "s"',
      'DROP TABLE "s"',
      'ALTER TABLE "__s" RENAME TO "s"',
    ]);
    assert.deepEqual(await rows(db, "SELECT id, up FROM s ORDER BY id"), [
      { id: 1, up: null },
      { id: 2, up: 1 },
      { id: 3, up: 2 },
    ]);
  });
}
