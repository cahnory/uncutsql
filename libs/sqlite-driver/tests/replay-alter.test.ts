// Hypothesis H4 of ADR 0036 and the ALTER TABLE behavior that static replay mirrors, on an
// in-memory database of the engine the driver runs on.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { dialect } from "@uncutsql/sqlite";

const open = (sql: string, foreignKeys = "ON") => {
  const database = new DatabaseSync(":memory:");
  database.exec(`PRAGMA foreign_keys=${foreignKeys}; ${sql}`);
  return database;
};
/** The stored declarations of both schemas. */
const stored = (database: DatabaseSync) =>
  database
    .prepare(
      `SELECT 'main' AS schema, sql FROM sqlite_schema WHERE sql IS NOT NULL
       UNION ALL SELECT 'temp', sql FROM temp.sqlite_schema WHERE sql IS NOT NULL`,
    )
    .all()
    .map((row) =>
      row["schema"] === "temp"
        ? String(row["sql"]).replace(/^CREATE (TABLE|VIEW|TRIGGER)/, "CREATE TEMP $1")
        : String(row["sql"]),
    );
const replay = (sql: string) =>
  Effect.runSync(Effect.result(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema)));
const structure = (sql: string) => {
  const result = replay(sql);
  assert.equal(result._tag, "Success", sql);
  const database = result._tag === "Success" ? result.success : undefined!;
  const sorted = (items: readonly { readonly name: string }[] = []) =>
    items.toSorted((a, b) => (a.name < b.name ? -1 : 1));
  return [sorted(database.tables), sorted(database.views), sorted(database.triggers)];
};

const setup = `CREATE TABLE t (id INTEGER PRIMARY KEY, up REFERENCES T (id), CHECK (t.id > 0));
  CREATE TABLE c (p REFERENCES t (id), FOREIGN KEY (p) REFERENCES t);
  CREATE TABLE u (a, id);
  CREATE INDEX i ON t (up) WHERE t.up > 0;
  CREATE VIEW v AS SELECT t.id, main.t.up, t.* FROM main.t
    WHERE EXISTS (SELECT 1 FROM u WHERE u.a = t.id);
  CREATE VIEW alias AS SELECT t.id, z.up FROM u AS t, t AS z;
  CREATE VIEW cte AS WITH t AS (SELECT 1 AS id) SELECT t.id FROM t;
  CREATE VIEW body AS WITH w AS (SELECT t.id FROM t) SELECT * FROM w
    UNION SELECT t.id FROM t ORDER BY t.id;
  CREATE VIEW nested AS SELECT s.id FROM (SELECT t.id FROM (t JOIN u ON u.a = t.id)) s;
  CREATE TRIGGER g AFTER UPDATE OF up ON t WHEN new.id > 0 BEGIN
    UPDATE t SET up = 1 WHERE t.id = new.id;
    DELETE FROM u WHERE a IN (SELECT t.id FROM t);
    INSERT INTO t (id) SELECT 1 FROM u;
    SELECT * FROM t;
  END;
  CREATE TEMP VIEW tv AS SELECT t.id FROM t;
  CREATE TEMP TRIGGER tg AFTER INSERT ON main.t BEGIN SELECT 1 FROM t; END;`;

test("H4: SQLite's rename rewrites foreign-key parents and bodies, foreign keys on or off", () => {
  const script = `${setup} ALTER TABLE t RENAME TO n;
    ALTER TABLE n ADD COLUMN extra TEXT NOT NULL DEFAULT 'x';`;
  for (const foreignKeys of ["ON", "OFF"]) {
    const declarations = stored(open(script, foreignKeys));
    // Static replay of the script gives what the declarations that SQLite stores give.
    assert.deepEqual(
      structure(script),
      structure(declarations.map((sql) => `${sql};`).join("\n")),
      foreignKeys,
    );
    assert.ok(declarations.some((sql) => sql.includes('REFERENCES "n"')));
  }
});

test("static replay accepts the ALTER TABLE statements that SQLite accepts", () => {
  const base = `CREATE TABLE t (a); INSERT INTO t VALUES (1);
    CREATE TABLE r (a); CREATE INDEX i ON t (a);`;
  const declarations = base.replace("INSERT INTO t VALUES (1);", "");
  for (const [holder, statement] of [
    ["", "ALTER TABLE r RENAME TO s"],
    ["", "ALTER TABLE r RENAME TO R"],
    ["", "ALTER TABLE r RENAME TO t"],
    ["", "ALTER TABLE r RENAME TO i"],
    ["", "ALTER TABLE r RENAME TO sqlite_r"],
    ["", "ALTER TABLE i RENAME TO s"],
    ["", "ALTER TABLE x RENAME TO s"],
    ["CREATE VIEW v AS SELECT * FROM missing", "ALTER TABLE r RENAME TO s"],
    ["CREATE VIEW v AS SELECT 1 WHERE 1 IN r", "ALTER TABLE r RENAME TO s"],
    ["CREATE TEMP VIEW v AS SELECT * FROM missing", "ALTER TABLE r RENAME TO s"],
    ["CREATE TRIGGER g AFTER INSERT ON t BEGIN DELETE FROM x; END", "ALTER TABLE r RENAME TO s"],
    ["CREATE VIEW v AS SELECT * FROM t; DROP TABLE t", "ALTER TABLE r RENAME TO t"],
    ["CREATE TABLE q (p REFERENCES t); DROP TABLE t", "ALTER TABLE r RENAME TO t"],
    ["CREATE VIEW v AS SELECT * FROM missing", "ALTER TABLE r ADD b"],
    [
      "CREATE VIEW v AS SELECT * FROM missing; CREATE TEMP TABLE y (a)",
      "ALTER TABLE y RENAME TO z",
    ],
    ["", "ALTER TABLE t ADD A"],
    ["", "ALTER TABLE t ADD b PRIMARY KEY"],
    ["", "ALTER TABLE t ADD b UNIQUE"],
    ["", "ALTER TABLE t ADD b NOT NULL"],
    ["", "ALTER TABLE t ADD b NOT NULL DEFAULT (NULL)"],
    ["", "ALTER TABLE t ADD b NOT NULL DEFAULT 0"],
    ["", "ALTER TABLE t ADD b AS (a) STORED"],
    ["", "ALTER TABLE t ADD b AS (a)"],
    ["", "ALTER TABLE t ADD b CHECK (b > 0)"],
    ["", "ALTER TABLE t ADD b REFERENCES r"],
  ] as const) {
    let accepted = true;
    const database = open(`${base} ${holder};`);
    try {
      database.exec(statement);
    } catch {
      accepted = false;
    }
    const script = `${declarations} ${holder}${holder && ";"} ${statement};`;
    assert.equal(replay(script)._tag === "Success", accepted, `${holder}; ${statement}`);
  }
});
