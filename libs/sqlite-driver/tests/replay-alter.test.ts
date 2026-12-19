// Hypothesis H4 of ADR 0036 and the ALTER TABLE behavior that static replay mirrors, on an
// in-memory database of the engine the driver runs on.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";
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

const columns = `CREATE TABLE t (a INTEGER PRIMARY KEY CHECK (A > 0), b REFERENCES T (a),
    g AS (a + 1), s INT AS (a) STORED, d DEFAULT 'a', UNIQUE (a, b), CHECK (t.a <> b),
    FOREIGN KEY (a) REFERENCES t (a));
  CREATE TABLE c (a REFERENCES t (a), p, CHECK (a > 0), FOREIGN KEY (p) REFERENCES t (A));
  CREATE TABLE u (a, k);
  CREATE INDEX i ON t (lower(a), a COLLATE NOCASE DESC, b) WHERE t.a < 9 AND a > 0;
  CREATE INDEX literal ON t ('a');
  CREATE VIEW v AS SELECT a, t.a AS q, main.t.A AS r, b AS a2 FROM t
    WHERE a > 0 GROUP BY a HAVING count(a) ORDER BY a;
  CREATE VIEW shadow AS SELECT b AS a FROM t ORDER BY a COLLATE NOCASE;
  CREATE VIEW expression AS SELECT a + 1 AS next, (a), likely(a), b AS "a b" FROM t ORDER BY a + 1;
  CREATE VIEW correlated AS SELECT (SELECT a FROM c) AS x, (SELECT k FROM u WHERE k = t.a) AS y
    FROM t;
  CREATE VIEW joined AS SELECT b FROM t JOIN u ON u.a = t.a;
  CREATE VIEW other AS SELECT a, k FROM u;
  CREATE VIEW nested AS WITH w AS (SELECT a AS n FROM t) SELECT s.n FROM (SELECT n FROM w) s;
  CREATE VIEW listed(a) AS SELECT a FROM t;
  CREATE VIEW over AS SELECT a FROM listed;
  CREATE VIEW head AS SELECT a FROM t UNION SELECT k FROM u ORDER BY a;
  CREATE VIEW named AS SELECT k AS a FROM u UNION SELECT a FROM t ORDER BY a;
  CREATE TRIGGER g AFTER UPDATE OF a, b ON t WHEN new.a > old.A BEGIN
    UPDATE t SET a = a + 1 WHERE t.a = new.a;
    UPDATE u SET a = new.a WHERE a = (SELECT a FROM t);
    INSERT INTO t (a, b) SELECT a, new.a FROM t;
    INSERT INTO u (a) SELECT a FROM t;
    DELETE FROM t WHERE a = old.a;
    DELETE FROM u WHERE a IN (SELECT t.a FROM t);
  END;
  CREATE TRIGGER unrelated AFTER UPDATE OF a ON u WHEN new.a > 0 BEGIN SELECT old.a; END;
  CREATE TEMP VIEW tv AS SELECT a FROM t;
  CREATE TEMP TRIGGER tg AFTER UPDATE OF a ON main.t BEGIN SELECT new.a; END;`;

test("SQLite's column rename rewrites constraints, indexes, foreign keys, triggers and views", () => {
  for (const rename of [
    "RENAME COLUMN a TO z",
    'RENAME "A" TO "x y"',
    "RENAME COLUMN a TO A",
    // A column that ADD COLUMN added.
    "ADD n REFERENCES u; ALTER TABLE t RENAME n TO z",
  ]) {
    const script = `${columns} ALTER TABLE t ${rename};`;
    for (const foreignKeys of ["ON", "OFF"]) {
      assert.deepEqual(
        structure(script),
        structure(
          stored(open(script, foreignKeys))
            .map((sql) => `${sql};`)
            .join("\n"),
        ),
        `${rename}, ${foreignKeys}`,
      );
    }
  }
});

const accepts = (declarations: string, statement: string) => {
  const database = open(`${declarations};`);
  try {
    database.exec(statement);
    return true;
  } catch {
    return false;
  }
};

test("static replay accepts the column renames that SQLite accepts", () => {
  const base = "CREATE TABLE t (a, b); CREATE TABLE u (z, k); CREATE INDEX i ON t (a)";
  for (const [holder, statement] of [
    ["", "ALTER TABLE t RENAME a TO z"],
    ["", "ALTER TABLE T RENAME COLUMN A TO a"],
    ["", "ALTER TABLE t RENAME a TO sqlite_a"],
    ["", "ALTER TABLE t RENAME missing TO z"],
    ["", "ALTER TABLE t RENAME rowid TO z"],
    ["", "ALTER TABLE t RENAME a TO B"],
    ["", "ALTER TABLE x RENAME a TO z"],
    ["", "ALTER TABLE i RENAME a TO z"],
    ["CREATE VIEW v AS SELECT 1 AS n", "ALTER TABLE v RENAME n TO z"],
    ["CREATE VIEW v AS SELECT missing FROM u", "ALTER TABLE t RENAME a TO z"],
    ["CREATE VIEW v AS SELECT * FROM missing", "ALTER TABLE t RENAME a TO z"],
    ["CREATE TEMP VIEW v AS SELECT * FROM missing", "ALTER TABLE t RENAME a TO z"],
    [
      "CREATE TRIGGER g AFTER INSERT ON u BEGIN SELECT missing FROM u; END",
      "ALTER TABLE t RENAME a TO z",
    ],
    [
      "CREATE VIEW v AS SELECT * FROM t; CREATE VIEW w AS SELECT a FROM v",
      "ALTER TABLE t RENAME a TO z",
    ],
    [
      "CREATE VIEW v AS SELECT a FROM t; CREATE VIEW w AS SELECT v.a FROM v",
      "ALTER TABLE t RENAME a TO z",
    ],
    ["CREATE VIEW v AS SELECT x.a FROM (SELECT a FROM t) x", "ALTER TABLE t RENAME a TO z"],
    ["CREATE VIEW v AS WITH q AS (SELECT a FROM t) SELECT a FROM q", "ALTER TABLE t RENAME a TO z"],
    [
      "CREATE VIEW v AS WITH RECURSIVE q AS (SELECT a FROM t UNION SELECT a FROM q) SELECT * FROM q",
      "ALTER TABLE t RENAME a TO z",
    ],
    ["CREATE VIEW v AS SELECT 1 AS n FROM t JOIN t AS y USING (a)", "ALTER TABLE t RENAME a TO z"],
    ["CREATE VIEW v AS SELECT z FROM t, u", "ALTER TABLE t RENAME a TO z"],
    [
      "CREATE TRIGGER g AFTER DELETE ON t WHEN a BEGIN SELECT 1 AS n; END",
      "ALTER TABLE t RENAME a TO z",
    ],
    [
      "CREATE VIEW v AS SELECT a FROM t; CREATE TRIGGER g INSTEAD OF UPDATE ON v WHEN new.a BEGIN SELECT 1 AS n; END",
      "ALTER TABLE t RENAME a TO z",
    ],
    [
      "CREATE TRIGGER g AFTER INSERT ON u BEGIN INSERT INTO t (missing) VALUES (1); END",
      "ALTER TABLE t RENAME a TO z",
    ],
    ["CREATE VIEW v AS SELECT name FROM sqlite_master", "ALTER TABLE t RENAME a TO z"],
  ] as const) {
    const declarations = `${base}${holder && "; "}${holder}`;
    const accepted = accepts(declarations, statement);
    assert.equal(
      replay(`${declarations}; ${statement};`)._tag === "Success",
      accepted,
      `${holder}; ${statement}`,
    );
  }
});

test("static replay refuses the column renames it cannot mirror, naming the dependent", () => {
  for (const [holder, rename] of [
    ["CREATE VIEW v AS SELECT a + 1 FROM t", "a TO z"],
    ["CREATE VIEW v AS SELECT a FROM u NATURAL JOIN t", "a TO z"],
    ["CREATE VIEW v AS SELECT (SELECT a FROM json_each('[]')) AS n FROM t", "a TO z"],
  ] as const) {
    const declarations = `CREATE TABLE t (a, b); CREATE TABLE u (a); ${holder}`;
    assert.ok(accepts(declarations, `ALTER TABLE t RENAME ${rename}`), holder);
    const result = replay(`${declarations}; ALTER TABLE t RENAME ${rename};`);
    assert.equal(result._tag, "Failure", holder);
    assert.match(JSON.stringify(result), /DependentObject.*view v /, holder);
  }
});

const engine = String(
  new DatabaseSync(":memory:").prepare("SELECT sqlite_version() v").get()!["v"],
);
const versionAtLeast = (major: number, minor: number, patch: number) => {
  const version = engine.split(".").map(Number);
  for (const [index, minimum] of [major, minor, patch].entries()) {
    if (version[index] !== minimum) {
      return version[index]! > minimum;
    }
  }
  return true;
};

test("static replay refuses a rename to a rowid alias, on which SQLite versions disagree", () => {
  const declarations = "CREATE TABLE t (a, b)";
  const statement = "ALTER TABLE t RENAME a TO oid";
  // SQLite 3.53 accepts the rename; 3.54 refuses it. Static replay refuses it on every version.
  const database = open(declarations);
  try {
    if (versionAtLeast(3, 54, 0)) {
      assert.throws(() => database.exec(statement), {
        message: "cannot rename to rowid alias: oid",
      });
    } else {
      database.exec(statement);
      assert.equal(
        database.prepare("SELECT sql FROM sqlite_schema WHERE name = 't'").get()!["sql"],
        "CREATE TABLE t (oid, b)",
      );
    }
  } finally {
    database.close();
  }
  const result = replay(`${declarations}; ${statement};`);
  assert.match(JSON.stringify(result), /"code":"IncompatibleChange"/);
});

test("static replay refuses each DROP COLUMN that SQLite refuses", () => {
  const base = "CREATE TABLE t (a, b, c); CREATE TABLE u (x, b)";
  const table = (body: string) => `CREATE TABLE t (${body}); CREATE TABLE u (x, b)`;
  for (const [declarations, code, column = "b"] of [
    [base, "UndeclaredColumn", "z"],
    [table("a, b PRIMARY KEY"), "IncompatibleChange"],
    [table("a, b, PRIMARY KEY (a, b)"), "IncompatibleChange"],
    [table("a, b UNIQUE"), "IncompatibleChange"],
    [table("a, b, UNIQUE (a, b)"), "IncompatibleChange"],
    [table("b"), "IncompatibleChange"],
    [table("b, g AS (1)"), "IncompatibleChange"],
    [`${base}; CREATE INDEX i ON t (b)`, "DependentObject"],
    [`${base}; CREATE INDEX i ON t (lower(b))`, "DependentObject"],
    [`${base}; CREATE INDEX i ON t ('b' COLLATE NOCASE)`, "DependentObject"],
    [`${base}; CREATE INDEX i ON t (a) WHERE b > 0`, "DependentObject"],
    [table("a CHECK (b > 0), b"), "DependentObject"],
    [table("a, b, CHECK (t.b > 0)"), "DependentObject"],
    [
      `CREATE TABLE p (id PRIMARY KEY); ${table("a, b, FOREIGN KEY (b) REFERENCES p")}`,
      "DependentObject",
    ],
    [table("a, b, c AS (b)"), "DependentObject"],
    [`${base}; CREATE VIEW v AS SELECT b FROM t`, "DependentObject"],
    [`${base}; CREATE TEMP VIEW v AS SELECT b FROM t`, "DependentObject"],
    [
      `${base}; CREATE VIEW v AS SELECT * FROM t; CREATE VIEW w AS SELECT b FROM v`,
      "DependentObject",
    ],
    [`${base}; CREATE VIEW v AS SELECT * FROM t UNION SELECT 1, 2, 3`, "DependentObject"],
    [`${base}; CREATE VIEW v AS SELECT a FROM t JOIN u USING (b)`, "DependentObject"],
    [`${base}; CREATE VIEW v AS SELECT missing FROM u`, "DependentObject"],
    [`${base}; CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT new.b; END`, "DependentObject"],
    [
      `${base}; CREATE TRIGGER g AFTER INSERT ON u BEGIN DELETE FROM t WHERE b; END`,
      "DependentObject",
    ],
    [
      `${base}; CREATE TRIGGER g AFTER INSERT ON u BEGIN INSERT INTO t (a) VALUES (1) ON CONFLICT (b) DO NOTHING; END`,
      "DependentObject",
    ],
  ] as const) {
    const statement = `ALTER TABLE t DROP COLUMN ${column}`;
    assert.equal(accepts(declarations, statement), false, declarations);
    const result = replay(`${declarations}; ${statement};`);
    assert.match(JSON.stringify(result), new RegExp(`"code":"${code}"`), declarations);
  }
});

test("static replay accepts the DROP COLUMN that SQLite accepts", () => {
  const base = "CREATE TABLE t (a, b, c); CREATE TABLE u (x, b)";
  const table = (body: string) => `CREATE TABLE t (${body}); CREATE TABLE u (x, b)`;
  for (const declarations of [
    base,
    `CREATE TABLE p (id PRIMARY KEY); ${table("a, b REFERENCES p")}`,
    // A foreign key that names the column as its parent.
    `${base}; CREATE TABLE child (p REFERENCES t (b))`,
    table("a, b, c, FOREIGN KEY (c) REFERENCES t (b)"),
    table("a, b CHECK (a > 0) DEFAULT 1 NOT NULL"),
    table("a, b AS (a)"),
    `${base}; CREATE INDEX i ON t (a) WHERE a <> 'b'; CREATE INDEX j ON u (b)`,
    `${base}; CREATE VIEW v AS SELECT * FROM t; CREATE VIEW w (p, q, r) AS SELECT * FROM t`,
    `${base}; CREATE VIEW v AS SELECT * FROM t NATURAL JOIN u UNION SELECT 1, 2, 3, 4`,
    `${base}; CREATE VIEW v AS SELECT (SELECT b FROM t) FROM u`,
    `${base}; CREATE TRIGGER g AFTER UPDATE OF b ON t BEGIN SELECT 1; END`,
    `${base}; CREATE TRIGGER g AFTER INSERT ON u BEGIN UPDATE t SET b = 1; INSERT INTO t (b) VALUES (1); END`,
  ]) {
    const statement = "ALTER TABLE t DROP b";
    assert.ok(accepts(declarations, statement), declarations);
    const result = replay(`${declarations}; ${statement};`);
    assert.equal(result._tag, "Success", `${declarations}: ${JSON.stringify(result)}`);
  }
});

test("static replay refuses to drop a rowid alias, on which SQLite versions disagree", () => {
  const declarations = "CREATE TABLE t (rowid, a)";
  // SQLite 3.50 accepts it; 3.54 refuses it.
  if (versionAtLeast(3, 54, 0)) {
    assert.equal(accepts(declarations, "ALTER TABLE t DROP rowid"), false);
  }
  const result = replay(`${declarations}; ALTER TABLE t DROP rowid;`);
  assert.match(JSON.stringify(result), /"code":"IncompatibleChange"/);
});

test("static replay refuses each constraint action that SQLite refuses", () => {
  const setup = `CREATE TABLE t (a CONSTRAINT u UNIQUE, b, CONSTRAINT k PRIMARY KEY (b));
    CREATE VIEW v AS SELECT a FROM t;`;
  for (const [statement, code, native] of [
    ["x ADD CHECK (1)", "UndeclaredTable", /no such table/],
    ["x DROP CONSTRAINT u", "UndeclaredTable", /no such table/],
    ["x ALTER a SET NOT NULL", "UndeclaredTable", /no such table/],
    ["x ALTER a DROP NOT NULL", "UndeclaredTable", /no such table/],
    ["v ADD CHECK (a)", "WrongObjectKind", /cannot edit constraints of view/],
    ["v DROP CONSTRAINT u", "WrongObjectKind", /cannot edit constraints of view/],
    ["v ALTER a SET NOT NULL", "WrongObjectKind", /cannot edit constraints of view/],
    ["v ALTER a DROP NOT NULL", "WrongObjectKind", /cannot edit constraints of view/],
    ["t ADD CONSTRAINT U CHECK (a)", "IncompatibleChange", /constraint U already exists/],
    ["t ADD CONSTRAINT k CHECK (a)", "IncompatibleChange", /constraint k already exists/],
    ["t ADD CHECK (z > 0)", "UndeclaredColumn", /no such column: z/],
    ["t ADD CHECK (x.a)", "UndeclaredColumn", /no such column: x\.a/],
    ["t ADD CHECK (temp.t.a)", "UndeclaredColumn", /no such column: temp\.t\.a/],
    ['t ADD CHECK (a <> "z")', "UndeclaredColumn", /no such column: "z"/],
    ["t ADD CHECK (a IN (SELECT 1))", "IncompatibleChange", /subqueries prohibited/],
    ["t ADD CHECK (EXISTS (SELECT 1))", "IncompatibleChange", /subqueries prohibited/],
    ["t ADD CHECK (a IN t)", "IncompatibleChange", /subqueries prohibited/],
    ["t ADD CHECK (a > ?)", "IncompatibleChange", /parameters prohibited/],
    ["t ADD CHECK (RAISE(ABORT, 'trigger only'))", "IncompatibleChange", /trigger/],
    ["t ADD CHECK (count(a))", "IncompatibleChange", /aggregate function/],
    ["t ADD CHECK (max(a))", "IncompatibleChange", /aggregate function/],
    ["t ADD CHECK (sum(a) OVER ())", "IncompatibleChange", /window function/],
    ["t DROP CONSTRAINT z", "IncompatibleChange", /no such constraint/],
    ["t DROP CONSTRAINT u", "IncompatibleChange", /may not be dropped/],
    ["t DROP CONSTRAINT k", "IncompatibleChange", /may not be dropped/],
    ["t ALTER z SET NOT NULL", "UndeclaredColumn", /no such column/],
    ["t ALTER z DROP NOT NULL", "UndeclaredColumn", /no such column/],
    ["t ALTER rowid SET NOT NULL", "UndeclaredColumn", /no such column/],
  ] as const) {
    const database = open(setup);
    assert.throws(() => database.exec(`ALTER TABLE ${statement}`), native, statement);
    const result = replay(`${setup} ALTER TABLE ${statement};`);
    assert.equal(result._tag, "Failure", statement);
    if (result._tag === "Failure") {
      assert.deepEqual(
        (result.failure as SchemaDiffError).diagnostics.map((item) => item.code),
        [code],
        statement,
      );
    }
  }
});

test("static replay refuses to drop foreign keys, on which SQLite versions disagree", () => {
  for (const [declaration, storedTable] of [
    ["a CONSTRAINT x REFERENCES p, b", "CREATE TABLE t (a, b)"],
    ["a, CONSTRAINT x FOREIGN KEY (a) REFERENCES p", "CREATE TABLE t (a)"],
  ] as const) {
    const setup = `CREATE TABLE t (${declaration}); CREATE VIEW broken AS SELECT * FROM gone;`;
    const statement = "ALTER TABLE t DROP CONSTRAINT x";
    const database = open(setup);
    try {
      if (versionAtLeast(3, 54, 0)) {
        database.exec(statement);
        assert.equal(
          database.prepare("SELECT sql FROM sqlite_schema WHERE name = 't'").get()!["sql"],
          storedTable,
          declaration,
        );
        assert.equal(
          database.prepare("SELECT sql FROM sqlite_schema WHERE name = 'broken'").get()!["sql"],
          "CREATE VIEW broken AS SELECT * FROM gone",
          declaration,
        );
      } else if (versionAtLeast(3, 53, 0)) {
        // SQLite 3.53 refuses the drop; static replay refuses it on every version.
        assert.throws(
          () => database.exec(statement),
          { message: "constraint may not be dropped: x" },
          declaration,
        );
      } else {
        // The constraint actions do not exist before SQLite 3.53.
        assert.throws(
          () => database.exec(statement),
          { message: 'near "CONSTRAINT": syntax error' },
          declaration,
        );
      }
    } finally {
      database.close();
    }
    const result = replay(`${setup}; ${statement};`);
    assert.equal(result._tag, "Failure", declaration);
    if (result._tag === "Failure") {
      assert.deepEqual(
        (result.failure as SchemaDiffError).diagnostics.map((item) => item.code),
        ["IncompatibleChange"],
        declaration,
      );
    }
  }
});

test("the constraint actions leave the structure that SQLite stores", () => {
  const broken = "CREATE VIEW broken AS SELECT * FROM gone;";
  for (const [declaration, actions] of [
    ["a, b", ["ADD CHECK (t.a > rowid)", "ADD CONSTRAINT x CHECK (main.t.b) ON CONFLICT IGNORE"]],
    ["a, b CONSTRAINT x NOT NULL", ["ADD CHECK (a)"]],
    ["a CONSTRAINT x CHECK (a), b CONSTRAINT x CHECK (b)", ["DROP CONSTRAINT X"]],
    ["a, CONSTRAINT x CHECK (a), CONSTRAINT x UNIQUE (a)", ["DROP CONSTRAINT x"]],
    ["a CONSTRAINT x DEFAULT 1", ["DROP CONSTRAINT x"]],
    ["a CONSTRAINT x COLLATE nocase", ["DROP CONSTRAINT x"]],
    ["a, b CONSTRAINT x AS (a)", ["DROP CONSTRAINT x"]],
    ["a CONSTRAINT x DEFAULT 1 NOT NULL, CHECK (a)", ["DROP CONSTRAINT x"]],
    ["a CONSTRAINT x NOT NULL DEFAULT 1", ["ALTER a DROP NOT NULL"]],
    ["a CONSTRAINT x NOT NULL ON CONFLICT IGNORE DEFAULT 1", ["ALTER a SET NOT NULL"]],
    ["a NOT NULL ON CONFLICT IGNORE UNIQUE NOT NULL", ["ALTER a SET NOT NULL ON CONFLICT FAIL"]],
    ["a CONSTRAINT x CHECK (a), b", ["ALTER COLUMN a SET NOT NULL"]],
    ["a, b AS (a)", ["ALTER b SET NOT NULL", "ALTER b DROP NOT NULL", "ALTER a DROP NOT NULL"]],
    ["a, b CONSTRAINT x NOT NULL, CHECK (a)", ["DROP b"]],
    ["a CONSTRAINT y NOT NULL, b, CHECK (a)", ["DROP b"]],
    ["a, b CONSTRAINT x NOT NULL, CHECK (a)", ["DROP b", "ADD CONSTRAINT x CHECK (a)"]],
  ] as const) {
    // Unlike the constraint actions, DROP COLUMN is refused while a view does not resolve.
    const view = (actions as readonly string[]).includes("DROP b") ? "" : broken;
    const script = `CREATE TABLE t (${declaration}); ${view}
      ${actions.map((action) => `ALTER TABLE t ${action};`).join(" ")}`;
    assert.deepEqual(
      structure(script),
      structure(
        stored(open(script))
          .map((sql) => `${sql};`)
          .join("\n"),
      ),
      script,
    );
  }
});
