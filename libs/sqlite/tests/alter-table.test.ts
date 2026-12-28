import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DiffDiagnostic, SchemaDiffError } from "@uncutsql/core";

import { dialect, languageService, toDatabaseSchema } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const format = (sql: string) => Effect.runSync(dialect.format(parse(sql)));
const model = (sql: string) => Effect.runSync(toDatabaseSchema(parse(sql)));

const diagnosticsOf = (sql: string): readonly DiffDiagnostic[] =>
  (Effect.runSync(Effect.flip(toDatabaseSchema(parse(sql)))) as SchemaDiffError).diagnostics;
const located = (sql: string) => diagnosticsOf(sql).map(({ code, statement }) => [code, statement]);

/** Two scripts give the same structure, whatever the order of their objects. */
const same = (actual: string, expected: string) => {
  const sorted = (sql: string) => {
    const database = model(sql);
    const byName = <A extends { readonly name: string }>(items: readonly A[] = []) =>
      items.toSorted((a, b) => (a.name < b.name ? -1 : 1));
    return {
      tables: byName(database.tables),
      triggers: byName(database.triggers),
      views: byName(database.views),
    };
  };
  assert.deepEqual(sorted(actual), sorted(expected));
};

test("both ALTER TABLE forms parse, format and parse again", () => {
  for (const [source, formatted] of [
    ["alter table main.t rename to u", 'ALTER TABLE "main"."t" RENAME TO "u";'],
    ["ALTER TABLE t ADD b TEXT", 'ALTER TABLE "t" ADD "b" TEXT;'],
    [
      "ALTER TABLE t ADD COLUMN b INTEGER NOT NULL DEFAULT 0",
      'ALTER TABLE "t" ADD COLUMN "b" INTEGER NOT NULL DEFAULT 0;',
    ],
    ["ALTER TABLE t ADD COLUMN b", 'ALTER TABLE "t" ADD COLUMN "b";'],
  ] as const) {
    assert.equal(format(source), formatted, source);
    assert.deepEqual(parse(formatted), parse(source), source);
  }
  assert.deepEqual(parse("ALTER TABLE t ADD b"), [
    {
      _tag: "AlterTableAddColumn",
      column: { constraints: [], name: "b", typeName: undefined },
      columnKeyword: false,
      name: "t",
    },
  ]);
  const analysis = languageService.analyze("CREATE TABLE t (a); ALTER TABLE t RENAME TO u;");
  assert.deepEqual(analysis.diagnostics, []);
  assert.equal(analysis.symbols.length, 1);
});

test("RENAME COLUMN parses with and without COLUMN, and formats canonically", () => {
  for (const [source, formatted] of [
    ["alter table main.t rename column a to b", 'ALTER TABLE "main"."t" RENAME COLUMN "a" TO "b";'],
    ["ALTER TABLE t RENAME a TO b", 'ALTER TABLE "t" RENAME "a" TO "b";'],
  ] as const) {
    assert.equal(format(source), formatted, source);
    assert.deepEqual(parse(formatted), parse(source), source);
  }
});

test("RENAME COLUMN preconditions and refusals", () => {
  const setup = "CREATE TABLE t (a, b);";
  for (const [statement, code] of [
    ["ALTER TABLE x RENAME a TO c", "UndeclaredTable"],
    ["ALTER TABLE t RENAME c TO d", "UndeclaredColumn"],
    ["ALTER TABLE t RENAME a TO B", "DuplicateColumn"],
    ["ALTER TABLE t RENAME a TO rowid", "IncompatibleChange"],
  ] as const) {
    assert.deepEqual(located(`${setup} ${statement};`), [[code, 1]], statement);
  }
  assert.deepEqual(located(`CREATE TABLE t ("true"); ALTER TABLE t RENAME "true" TO c;`), [
    ["IncompatibleChange", 1],
  ]);
  assert.match(
    diagnosticsOf(`${setup} CREATE VIEW v AS SELECT a + 1 FROM t; ALTER TABLE t RENAME a TO c;`)[0]!
      .message,
    /view v names a result column/,
  );
});

test("ADD COLUMN appends the column", () => {
  same(
    `CREATE TABLE p (id INTEGER PRIMARY KEY);
     CREATE TABLE t (a);
     CREATE INDEX i ON t (a);
     ALTER TABLE T ADD COLUMN b TEXT NOT NULL DEFAULT 'x';
     ALTER TABLE main.t ADD c REFERENCES p;
     ALTER TABLE t ADD d CHECK (d > 0);
     ALTER TABLE t ADD e AS (a + 1);
     CREATE INDEX j ON t (b);`,
    `CREATE TABLE p (id INTEGER PRIMARY KEY);
     CREATE TABLE t (a, b TEXT NOT NULL DEFAULT 'x', c REFERENCES p, d CHECK (d > 0), e AS (a + 1));
     CREATE INDEX i ON t (a);
     CREATE INDEX j ON t (b);`,
  );
});

test("RENAME TO rewrites foreign-key parents, views, triggers and indexes", () => {
  same(
    `CREATE TABLE t (id INTEGER PRIMARY KEY, up REFERENCES T (id), CHECK (t.id > 0));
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
     CREATE TEMP TRIGGER tg AFTER INSERT ON main.t BEGIN SELECT 1 FROM t; END;
     ALTER TABLE t RENAME TO n;`,
    `CREATE TABLE n (id INTEGER PRIMARY KEY, up REFERENCES n (id), CHECK (n.id > 0));
     CREATE TABLE c (p REFERENCES n (id), FOREIGN KEY (p) REFERENCES n);
     CREATE TABLE u (a, id);
     CREATE INDEX i ON n (up) WHERE n.up > 0;
     CREATE VIEW v AS SELECT n.id, main.n.up, n.* FROM main.n
       WHERE EXISTS (SELECT 1 FROM u WHERE u.a = n.id);
     CREATE VIEW alias AS SELECT t.id, z.up FROM u AS t, n AS z;
     CREATE VIEW cte AS WITH t AS (SELECT 1 AS id) SELECT t.id FROM t;
     CREATE VIEW body AS WITH w AS (SELECT n.id FROM n) SELECT * FROM w
       UNION SELECT n.id FROM n ORDER BY n.id;
     CREATE VIEW nested AS SELECT s.id FROM (SELECT n.id FROM (n JOIN u ON u.a = n.id)) s;
     CREATE TRIGGER g AFTER UPDATE OF up ON n WHEN new.id > 0 BEGIN
       UPDATE n SET up = 1 WHERE n.id = new.id;
       DELETE FROM u WHERE a IN (SELECT n.id FROM n);
       INSERT INTO n (id) SELECT 1 FROM u;
       SELECT * FROM n;
     END;
     CREATE TEMP VIEW tv AS SELECT n.id FROM n;
     CREATE TEMP TRIGGER tg AFTER INSERT ON main.n BEGIN SELECT 1 FROM n; END;`,
  );
});

test("a rename leaves the references to a table of the same name in another schema", () => {
  same(
    `CREATE TABLE t (id);
     CREATE TEMP TABLE t (id);
     CREATE VIEW v AS SELECT id FROM t;
     CREATE TEMP VIEW tv AS SELECT id FROM t;
     ALTER TABLE main.t RENAME TO n;`,
    `CREATE TABLE n (id);
     CREATE TEMP TABLE t (id);
     CREATE VIEW v AS SELECT id FROM n;
     CREATE TEMP VIEW tv AS SELECT id FROM t;`,
  );
});

test("a rename frees the old name and gives the table its new one", () => {
  same(
    `CREATE TABLE t (a);
     CREATE INDEX i ON t (a);
     ALTER TABLE t RENAME TO u;
     CREATE TABLE t (b);
     CREATE INDEX j ON u (a);
     DROP INDEX i;`,
    `CREATE TABLE u (a);
     CREATE INDEX j ON u (a);
     CREATE TABLE t (b);`,
  );
  // The rebuild pattern: the children keep the name that the replacement takes.
  same(
    `CREATE TABLE t (id INTEGER PRIMARY KEY);
     CREATE TABLE c (p REFERENCES t);
     CREATE TABLE r (id INTEGER PRIMARY KEY, a);
     DROP TABLE t;
     ALTER TABLE r RENAME TO t;`,
    `CREATE TABLE c (p REFERENCES t);
     CREATE TABLE t (id INTEGER PRIMARY KEY, a);`,
  );
});

test("references that a rename removes resolve at the end", () => {
  const [late] = diagnosticsOf(
    "CREATE TABLE t (a); ALTER TABLE t RENAME TO u; CREATE VIEW v AS SELECT a FROM t;",
  );
  assert.deepEqual([late!.code, late!.statement], ["UndeclaredTable", 2]);
  const [added] = diagnosticsOf(`CREATE TABLE p (id INTEGER PRIMARY KEY);
    CREATE TABLE t (a);
    ALTER TABLE t ADD b REFERENCES p;
    DROP TABLE p;`);
  assert.equal(added!.statement, 2);
  assert.match(added!.message, /^ALTER TABLE t ADD COLUMN b: foreign-key parent p/);
});

test("RENAME TO preconditions", () => {
  const setup = `CREATE TABLE t (a);
    CREATE TABLE u (a);
    CREATE INDEX i ON t (a);
    CREATE VIEW v AS SELECT 1;`;
  for (const [statement, code] of [
    ["ALTER TABLE x RENAME TO y", "UndeclaredTable"],
    ["ALTER TABLE other.t RENAME TO y", "UndeclaredTable"],
    ["ALTER TABLE v RENAME TO y", "WrongObjectKind"],
    ["ALTER TABLE i RENAME TO y", "WrongObjectKind"],
    ["ALTER TABLE t RENAME TO u", "DuplicateTable"],
    ["ALTER TABLE t RENAME TO T", "DuplicateTable"],
    ["ALTER TABLE t RENAME TO v", "RelationNameCollision"],
    ["ALTER TABLE t RENAME TO i", "RelationNameCollision"],
    ["ALTER TABLE t RENAME TO sqlite_t", "IncompatibleChange"],
  ] as const) {
    assert.deepEqual(located(`${setup} ${statement};`), [[code, 4]], statement);
  }
  assert.equal(
    diagnosticsOf("ALTER TABLE main.x RENAME TO y;")[0]!.message,
    "ALTER TABLE main.x RENAME TO y: table main.x is not declared by an earlier statement",
  );
  // One mistake, one diagnostic: later statements on either name are silent.
  assert.deepEqual(located(`ALTER TABLE x RENAME TO y; ALTER TABLE y ADD b; DROP TABLE x;`), [
    ["UndeclaredTable", 0],
  ]);
});

test("RENAME TO is refused while a view or trigger reads a missing name", () => {
  const setup = "CREATE TABLE t (a); CREATE TABLE r (a);";
  for (const holder of [
    "CREATE VIEW v AS SELECT * FROM missing",
    "CREATE VIEW v AS SELECT 1 WHERE 1 IN r",
    "CREATE TEMP VIEW v AS SELECT * FROM missing",
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN DELETE FROM missing; END",
  ]) {
    assert.deepEqual(
      located(`${setup} ${holder}; ALTER TABLE r RENAME TO s;`).at(0),
      ["DependentObject", 3],
      holder,
    );
  }
  // The name being taken does not repair a view that is broken before the rename.
  assert.deepEqual(
    located(`${setup} CREATE VIEW v AS SELECT a FROM t; DROP TABLE t; ALTER TABLE r RENAME TO t;`),
    [["DependentObject", 4]],
  );
  // A temp rename does not read the views of main.
  model(
    "CREATE VIEW v AS SELECT * FROM missing; CREATE TEMP TABLE r (a); ALTER TABLE r RENAME TO s;",
  );
});

test("ADD COLUMN preconditions", () => {
  const setup = "CREATE TABLE t (a); CREATE VIEW v AS SELECT 1;";
  for (const [statement, code] of [
    ["ALTER TABLE x ADD b", "UndeclaredTable"],
    ["ALTER TABLE v ADD b", "WrongObjectKind"],
    ["ALTER TABLE t ADD A", "DuplicateColumn"],
    ["ALTER TABLE t ADD b PRIMARY KEY", "IncompatibleChange"],
    ["ALTER TABLE t ADD b UNIQUE", "IncompatibleChange"],
    ["ALTER TABLE t ADD b NOT NULL", "IncompatibleChange"],
    ["ALTER TABLE t ADD b NOT NULL DEFAULT NULL", "IncompatibleChange"],
    ["ALTER TABLE t ADD b NOT NULL DEFAULT (NULL)", "IncompatibleChange"],
    ["ALTER TABLE t ADD b AS (a) STORED", "IncompatibleChange"],
  ] as const) {
    assert.deepEqual(located(`${setup} ${statement};`), [[code, 2]], statement);
  }
  // A refused column is not applied.
  assert.deepEqual(located(`${setup} ALTER TABLE t ADD b UNIQUE; ALTER TABLE t ADD b;`), [
    ["IncompatibleChange", 2],
  ]);
});

test("DROP COLUMN parses with and without COLUMN, and formats canonically", () => {
  for (const [source, formatted] of [
    ["alter table main.t drop column c", 'ALTER TABLE "main"."t" DROP COLUMN "c";'],
    ["ALTER TABLE t DROP b", 'ALTER TABLE "t" DROP "b";'],
  ] as const) {
    assert.equal(format(source), formatted, source);
    assert.deepEqual(parse(formatted), parse(source), source);
  }
  assert.deepEqual(parse("ALTER TABLE t DROP b; ALTER TABLE t DROP COLUMN b"), [
    { _tag: "AlterTableDropColumn", column: "b", name: "t" },
    { _tag: "AlterTableDropColumn", column: "b", columnKeyword: true, name: "t" },
  ]);
});

test("DROP COLUMN removes the column", () => {
  same(
    `CREATE TABLE p (id INTEGER PRIMARY KEY);
     CREATE TABLE t (a, b REFERENCES p CHECK (b > a), c);
     CREATE INDEX i ON t (a);
     ALTER TABLE T DROP COLUMN B;
     ALTER TABLE main.t ADD d REFERENCES p;
     ALTER TABLE t DROP d;
     DROP TABLE p;`,
    `CREATE TABLE t (a, c);
     CREATE INDEX i ON t (a);`,
  );
});

test("DROP COLUMN preconditions and refusals", () => {
  for (const [setup, statement, code, reason] of [
    ["CREATE TABLE t (a, b)", "x DROP a", "UndeclaredTable", /table x is not declared/],
    ["CREATE TABLE t (a, b)", "t DROP z", "UndeclaredColumn", /does not have this column/],
    ["CREATE TABLE t (a PRIMARY KEY, b)", "t DROP a", "IncompatibleChange", /PRIMARY KEY/],
    ["CREATE TABLE t (a UNIQUE, b)", "t DROP a", "IncompatibleChange", /UNIQUE/],
    ["CREATE TABLE t (a)", "t DROP a", "IncompatibleChange", /another column/],
    [
      "CREATE TABLE t (a, b); CREATE INDEX i ON t (a)",
      "t DROP a",
      "DependentObject",
      /index i uses the column/,
    ],
    [
      "CREATE TABLE t (a, b CHECK (a))",
      "t DROP a",
      "DependentObject",
      /CHECK constraint of column b/,
    ],
    [
      "CREATE TABLE t (a, b, CHECK (a))",
      "t DROP a",
      "DependentObject",
      /CHECK constraint of the table/,
    ],
    [
      "CREATE TABLE t (a, b, FOREIGN KEY (a) REFERENCES t (b))",
      "t DROP a",
      "DependentObject",
      /foreign key of the table/,
    ],
    ["CREATE TABLE t (a, b AS (a), c)", "t DROP a", "DependentObject", /generated column b/],
    [
      "CREATE TABLE t (a, b); CREATE VIEW v AS SELECT a FROM t",
      "t DROP a",
      "DependentObject",
      /view v does not resolve after the drop/,
    ],
    [
      "CREATE TABLE t (a, b); CREATE TRIGGER g AFTER DELETE ON t BEGIN SELECT old.a; END",
      "t DROP a",
      "DependentObject",
      /trigger g does not resolve after the drop/,
    ],
  ] as const) {
    const diagnostics = diagnosticsOf(`${setup}; ALTER TABLE ${statement};`);
    assert.deepEqual(
      diagnostics.map((item) => item.code),
      [code],
      setup,
    );
    assert.match(diagnostics[0]!.message, reason, setup);
  }
});

test("the constraint actions parse, keep their optional words and format canonically", () => {
  for (const [source, formatted] of [
    ["alter table t add check (a > 0)", 'ALTER TABLE "t" ADD CHECK ("a" > 0);'],
    [
      "ALTER TABLE t ADD CONSTRAINT a_positive CHECK (a > 0)",
      'ALTER TABLE "t" ADD CONSTRAINT "a_positive" CHECK ("a" > 0);',
    ],
    [
      "ALTER TABLE t ADD CONSTRAINT a_small CHECK (a < 10) ON CONFLICT ABORT",
      'ALTER TABLE "t" ADD CONSTRAINT "a_small" CHECK ("a" < 10) ON CONFLICT ABORT;',
    ],
    ["ALTER TABLE main.t DROP CONSTRAINT x", 'ALTER TABLE "main"."t" DROP CONSTRAINT "x";'],
    ["ALTER TABLE t ALTER COLUMN a SET NOT NULL", 'ALTER TABLE "t" ALTER COLUMN "a" SET NOT NULL;'],
    ["ALTER TABLE t ALTER b SET NOT NULL", 'ALTER TABLE "t" ALTER "b" SET NOT NULL;'],
    [
      "ALTER TABLE t ALTER COLUMN c SET NOT NULL ON CONFLICT FAIL",
      'ALTER TABLE "t" ALTER COLUMN "c" SET NOT NULL ON CONFLICT FAIL;',
    ],
    [
      "ALTER TABLE t ALTER COLUMN a DROP NOT NULL",
      'ALTER TABLE "t" ALTER COLUMN "a" DROP NOT NULL;',
    ],
    ["ALTER TABLE t ALTER b DROP NOT NULL", 'ALTER TABLE "t" ALTER "b" DROP NOT NULL;'],
    [
      "CREATE TABLE t (a, CHECK (a) ON CONFLICT IGNORE)",
      'CREATE TABLE "t" ("a", CHECK ("a") ON CONFLICT IGNORE);',
    ],
  ] as const) {
    assert.equal(format(source), formatted, source);
    assert.deepEqual(parse(formatted), parse(source), source);
  }
  assert.deepEqual(parse("ALTER TABLE t ALTER b DROP NOT NULL; ALTER TABLE t DROP CONSTRAINT x"), [
    { _tag: "AlterTableDropNotNull", column: "b", name: "t" },
    { _tag: "AlterTableDropConstraint", constraint: "x", name: "t" },
  ]);
});

test("ADD CHECK adds a table constraint", () => {
  same(
    `CREATE TABLE t (a, b);
     ALTER TABLE t ADD CHECK (t.a > _rowid_);
     ALTER TABLE T ADD CONSTRAINT x CHECK (main.t.b) ON CONFLICT FAIL;`,
    "CREATE TABLE t (a, b, CHECK (t.a > _rowid_), CONSTRAINT x CHECK (main.t.b) ON CONFLICT FAIL);",
  );
  // The label that ends the last column names the constraint, as in the stored declaration.
  same(
    "CREATE TABLE t (a CONSTRAINT x NOT NULL); ALTER TABLE t ADD CHECK (a);",
    "CREATE TABLE t (a CONSTRAINT x NOT NULL, CHECK (a));",
  );
});

test("DROP CONSTRAINT drops the first CHECK or NOT NULL, or another constraint's name only", () => {
  for (const [before, after] of [
    ["a, CONSTRAINT x CHECK (a)", "a"],
    ["a CONSTRAINT x CHECK (a), b", "a, b"],
    ["a CONSTRAINT x NOT NULL, b", "a, b"],
    ["a CONSTRAINT x DEFAULT 1", "a DEFAULT 1"],
    ["a CONSTRAINT x COLLATE nocase", "a COLLATE nocase"],
    ["a, b CONSTRAINT x AS (a)", "a, b AS (a)"],
    ["a CONSTRAINT x CHECK (a), b CONSTRAINT x CHECK (b)", "a, b CONSTRAINT x CHECK (b)"],
    ["a, CONSTRAINT x CHECK (a), CONSTRAINT x UNIQUE (a)", "a, CONSTRAINT x UNIQUE (a)"],
    ["a CONSTRAINT x NOT NULL DEFAULT 1", "a DEFAULT 1"],
    ["a CONSTRAINT x DEFAULT 1 NOT NULL, CHECK (a)", "a DEFAULT 1 NOT NULL, CHECK (a)"],
  ] as const) {
    same(
      `CREATE TABLE t (${before}); ALTER TABLE t DROP CONSTRAINT X;`,
      `CREATE TABLE t (${after});`,
    );
  }
});

test("DROP CONSTRAINT refuses foreign keys, on which SQLite versions disagree", () => {
  for (const before of [
    "a CONSTRAINT x REFERENCES p, b",
    "a, CONSTRAINT x FOREIGN KEY (a) REFERENCES p",
  ] as const) {
    const [diagnostic, ...rest] = diagnosticsOf(
      `CREATE TABLE t (${before}); ALTER TABLE t DROP CONSTRAINT X;`,
    );
    assert.deepEqual(
      [diagnostic?.code, diagnostic?.statement, rest],
      ["IncompatibleChange", 1, []],
      before,
    );
    assert.match(diagnostic!.message, /SQLite versions disagree on dropping a foreign key/, before);
  }
});

test("DROP COLUMN of the last column takes its label off the first table constraint", () => {
  const [diagnostic, ...rest] = diagnosticsOf(
    `CREATE TABLE t (a, b CONSTRAINT x NOT NULL, CHECK (a));
     ALTER TABLE t DROP b;
     ALTER TABLE t DROP CONSTRAINT x;`,
  );
  assert.deepEqual([diagnostic?.code, diagnostic?.statement, rest], ["IncompatibleChange", 2, []]);
});

test("SET and DROP NOT NULL change the column's first NOT NULL", () => {
  for (const [before, action, after] of [
    ["a, b", "a SET NOT NULL", "a NOT NULL, b"],
    ["a DEFAULT 1", "a SET NOT NULL ON CONFLICT FAIL", "a DEFAULT 1 NOT NULL ON CONFLICT FAIL"],
    ["a NOT NULL ON CONFLICT FAIL", "a SET NOT NULL", "a NOT NULL"],
    [
      "a CONSTRAINT x NOT NULL ON CONFLICT IGNORE DEFAULT 1",
      "a SET NOT NULL ON CONFLICT FAIL",
      "a DEFAULT 1 NOT NULL ON CONFLICT FAIL",
    ],
    ["a CONSTRAINT x CHECK (a)", "a SET NOT NULL", "a CONSTRAINT x CHECK (a) NOT NULL"],
    ["a CONSTRAINT x NOT NULL UNIQUE NOT NULL", "a DROP NOT NULL", "a UNIQUE NOT NULL"],
    ["a", "a DROP NOT NULL", "a"],
    ["a PRIMARY KEY NOT NULL", "A DROP NOT NULL", "a PRIMARY KEY"],
  ] as const) {
    same(
      `CREATE TABLE t (${before}); ALTER TABLE t ALTER ${action};`,
      `CREATE TABLE t (${after});`,
    );
  }
});

test("constraint action preconditions and refusals", () => {
  const table = "CREATE TABLE t (a CONSTRAINT u UNIQUE, b, CONSTRAINT k PRIMARY KEY (b));";
  for (const [statement, code, reason] of [
    ["x ADD CHECK (a)", "UndeclaredTable", /table x is not declared/],
    ["x DROP CONSTRAINT u", "UndeclaredTable", /table x is not declared/],
    ["x ALTER a SET NOT NULL", "UndeclaredTable", /table x is not declared/],
    ["x ALTER a DROP NOT NULL", "UndeclaredTable", /table x is not declared/],
    ["t ADD CONSTRAINT U CHECK (a)", "IncompatibleChange", /already has constraint U/],
    ["t ADD CHECK (z > 0)", "UndeclaredColumn", /column z is not declared/],
    ["t ADD CHECK (x.a)", "UndeclaredColumn", /column x\.a is not declared/],
    ["t ADD CHECK (temp.t.a)", "UndeclaredColumn", /column temp\.t\.a is not declared/],
    ['t ADD CHECK (a <> "z")', "UndeclaredColumn", /column z is not declared/],
    ["t ADD CHECK (a IN (SELECT 1))", "IncompatibleChange", /subqueries/],
    ["t ADD CHECK (EXISTS (SELECT 1))", "IncompatibleChange", /subqueries/],
    ["t ADD CHECK (a IN t)", "IncompatibleChange", /subqueries/],
    ["t ADD CHECK (a > ?)", "IncompatibleChange", /parameters/],
    ["t ADD CHECK (RAISE(IGNORE))", "IncompatibleChange", /RAISE/],
    ["t ADD CHECK (count(a))", "IncompatibleChange", /aggregate/],
    ["t ADD CHECK (sum(a) OVER ())", "IncompatibleChange", /window/],
    ["t DROP CONSTRAINT z", "IncompatibleChange", /no constraint of this name/],
    ["t DROP CONSTRAINT u", "IncompatibleChange", /UNIQUE/],
    ["t DROP CONSTRAINT k", "IncompatibleChange", /PRIMARY KEY/],
    ["t ALTER z SET NOT NULL", "UndeclaredColumn", /does not have this column/],
    ["t ALTER rowid DROP NOT NULL", "UndeclaredColumn", /does not have this column/],
  ] as const) {
    const [diagnostic, ...rest] = diagnosticsOf(`${table} ALTER TABLE ${statement};`);
    assert.deepEqual([diagnostic?.code, diagnostic?.statement, rest], [code, 1, []], statement);
    assert.match(diagnostic!.message, reason, statement);
  }
  assert.deepEqual(located("CREATE VIEW v AS SELECT 1 AS a; ALTER TABLE v ALTER a SET NOT NULL;"), [
    ["WrongObjectKind", 1],
  ]);
});

test("the constraint actions refer to their table and column and write no data", () => {
  const sql = `CREATE TABLE t (a);
    ALTER TABLE t ADD CONSTRAINT x CHECK (a);
    ALTER TABLE t ALTER a SET NOT NULL;
    ALTER TABLE t ALTER a DROP NOT NULL;
    ALTER TABLE t DROP CONSTRAINT x;`;
  const { diagnostics, occurrences } = languageService.analyze(sql);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(occurrences!.map(({ end, start }) => sql.slice(start, end)).toSorted(), [
    "a",
    "a",
    "t",
    "t",
    "t",
    "t",
  ]);
  const flow = Effect.runSync(dialect.toDataFlow!(parse(sql)));
  assert.deepEqual(
    flow.slice(1).map((item) => ("steps" in item ? item.steps.length : item._tag)),
    [0, 0, 0, 0],
  );
});
