import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect, mysqlModel } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const parse = (text: string) => run(dialect.parse(text));
const modelOf = (text: string) => run(dialect.toDatabaseSchema(parse(text)));

const diagnosticsOf = (text: string) => {
  const result = run(Effect.result(dialect.toDatabaseSchema(parse(text))));
  assert.ok(Result.isFailure(result), `${text} is accepted`);
  return (result.failure as SchemaDiffError).diagnostics.map(({ code, message, statement }) => ({
    code,
    message,
    statement,
  }));
};

const codes = (text: string) => diagnosticsOf(text).map((item) => item.code);

const names = (text: string) => {
  const model = modelOf(text);
  return {
    tables: model.tables.map((table) => table.name),
    views: (model.views ?? []).map((view) => view.name),
  };
};

/** The foreign keys of the table `name`. */
const references = (text: string, name: string) =>
  modelOf(text)
    .tables.find((table) => table.name === name)!
    .constraints.filter((item) => item.kind === "ForeignKey")
    .map(({ properties }) => [properties["name"], properties["database"], properties["table"]]);

const family = `CREATE TABLE p (id INT NOT NULL PRIMARY KEY);
  CREATE TABLE c (p INT, KEY p (p), CONSTRAINT c_p FOREIGN KEY (p) REFERENCES p (id));`;

test("DROP TABLE, RENAME TABLE and DROP VIEW parse, format and survive JSON", () => {
  for (const [source, expected] of [
    ["drop table a", "DROP TABLE a;"],
    ["DROP TABLE d.a, `select`", "DROP TABLE d.a, `select`;"],
    ["drop view v,d.`W x`", "DROP VIEW v, d.`W x`;"],
    ["rename table a to b", "RENAME TABLE a TO b;"],
    ["RENAME TABLE d.a TO e.b, c TO a", "RENAME TABLE d.a TO e.b, c TO a;"],
  ] as const) {
    const value = parse(source);
    const text = run(dialect.format!(value));
    assert.equal(text, expected, source);
    assert.deepEqual(parse(text), value, source);
    assert.equal(run(dialect.format!(JSON.parse(JSON.stringify(value)))), text, source);
  }
});

test("the forms that are not read are named", () => {
  for (const [source, subject] of [
    ["DROP TABLE IF EXISTS a", /^DROP TABLE IF EXISTS at 1:12/],
    ["DROP TEMPORARY TABLE a", /^DROP TEMPORARY TABLE at 1:6/],
    ["DROP TABLE a CASCADE", /^DROP TABLE … CASCADE/],
    ["DROP VIEW IF EXISTS v", /^DROP VIEW IF EXISTS/],
    ["DROP VIEW v RESTRICT", /^DROP VIEW … RESTRICT/],
  ] as const) {
    const result = run(Effect.result(dialect.parse(source)));
    assert.ok(Result.isFailure(result), source);
    assert.match(result.failure.message, subject, source);
    assert.match(result.failure.message, /is not supported yet$/, source);
  }
});

test("DROP TABLE removes the table and frees its names", () => {
  assert.deepEqual(
    names(`CREATE TABLE a (x INT, KEY k (x), CONSTRAINT ck CHECK (x > 0));
      CREATE TABLE b (x INT);
      DROP TABLE a;
      CREATE TABLE A (x INT, CONSTRAINT ck CHECK (x > 0))`),
    { tables: ["b", "A"], views: [] },
  );
});

test("DROP TABLE is refused by another table's foreign key, unless that table goes too", () => {
  assert.deepEqual(diagnosticsOf(`${family} DROP TABLE p`), [
    {
      code: "DependentObject",
      message: "DROP TABLE p: a foreign key of table c references it",
      statement: 2,
    },
  ]);
  for (const list of ["c, p", "p, c"]) {
    assert.deepEqual(names(`${family} DROP TABLE ${list}`).tables, [], list);
  }
  assert.deepEqual(
    names(`CREATE TABLE s (id INT PRIMARY KEY, up INT, KEY up (up),
        FOREIGN KEY up (up) REFERENCES s (id));
      DROP TABLE s`).tables,
    [],
  );
});

test("DROP TABLE and DROP VIEW check each name", () => {
  const base = "CREATE TABLE a (x INT); CREATE VIEW v AS SELECT x FROM a;";
  for (const [statement, code, message] of [
    ["DROP TABLE n", "UndeclaredTable", "DROP TABLE n: table n is not declared"],
    ["DROP TABLE v", "WrongObjectKind", "DROP TABLE v: v is a view"],
    ["DROP TABLE A", "CaseMismatch", "DROP TABLE A: table A is declared as a"],
    ["DROP TABLE a, a", "UndeclaredTable", "DROP TABLE a: table a is listed twice"],
    ["DROP TABLE d.a", "UndeclaredNamespace", "DROP TABLE d.a: database d is not declared"],
    ["DROP VIEW n", "UndeclaredView", "DROP VIEW n: view n is not declared"],
    ["DROP VIEW a", "WrongObjectKind", "DROP VIEW a: a is a table"],
    ["DROP VIEW v, v", "UndeclaredView", "DROP VIEW v: view v is listed twice"],
  ] as const) {
    const found = diagnosticsOf(`${base} ${statement}`);
    assert.deepEqual(
      found.map((item) => [item.code, item.statement]),
      [[code, 2]],
      statement,
    );
    assert.ok(found[0]!.message.startsWith(message), found[0]!.message);
  }
});

test("a refused statement applies nothing and is reported once", () => {
  // `a` and `v` stay, so recreating them is not reported; `n` is not reported again.
  assert.deepEqual(
    codes(`CREATE TABLE a (x INT); DROP TABLE a, n; CREATE TABLE a (x INT); DROP TABLE n`),
    ["UndeclaredTable"],
  );
  assert.deepEqual(
    codes(`CREATE TABLE a (x INT); CREATE VIEW v AS SELECT x FROM a;
      DROP VIEW v, n; CREATE VIEW v AS SELECT x FROM a`),
    ["UndeclaredView"],
  );
  assert.deepEqual(
    codes(`CREATE TABLE a (x INT); RENAME TABLE a TO b, n TO m;
      CREATE INDEX i ON b (x); CREATE VIEW w AS SELECT x FROM m; CREATE TABLE a (x INT)`),
    ["UndeclaredTable"],
  );
  // The state is the one before the statement: the dropped name is still taken.
  assert.deepEqual(
    codes(`CREATE TABLE a (x INT, CONSTRAINT a_chk_1 CHECK (x > 0));
      RENAME TABLE a TO b, n TO m;
      CREATE TABLE z (x INT, CONSTRAINT a_chk_1 CHECK (x > 0))`),
    ["UndeclaredTable", "DuplicateConstraintName"],
  );
});

test("RENAME TABLE applies left to right, so a swap through a third name works", () => {
  const model = modelOf(`CREATE TABLE a (x INT); CREATE TABLE b (y INT);
    RENAME TABLE a TO t, b TO a, t TO b`);
  assert.deepEqual(
    model.tables.map((table) => [table.name, table.columns[0]!.name]),
    [
      ["b", "x"],
      ["a", "y"],
    ],
  );
  assert.deepEqual(names("CREATE TABLE a (x INT); RENAME TABLE a TO A").tables, ["A"]);
});

test("RENAME TABLE carries into foreign keys, across databases", () => {
  assert.deepEqual(references(`${family} RENAME TABLE p TO q`, "c"), [["c_p", undefined, "q"]]);
  const moved = `CREATE DATABASE d; CREATE DATABASE e;
    CREATE TABLE d.s (id INT NOT NULL PRIMARY KEY, up INT, KEY up (up),
      CONSTRAINT s_up FOREIGN KEY (up) REFERENCES s (id));
    CREATE TABLE d.c (s INT, KEY s (s), CONSTRAINT c_s FOREIGN KEY (s) REFERENCES s (id));
    RENAME TABLE d.s TO e.r;`;
  assert.deepEqual(references(moved, "c"), [["c_s", "e", "r"]]);
  assert.deepEqual(references(moved, "r"), [["s_up", "e", "r"]]);
  assert.deepEqual(codes(`${moved} DROP TABLE e.r`), ["DependentObject"]);
});

test("RENAME TABLE renames constraint names as the profile's rule says", () => {
  const script = `CREATE TABLE a (x INT, KEY x (x),
      CONSTRAINT a_chk_7 CHECK (x > 0), CONSTRAINT other CHECK (x < 9), CHECK (x <> 5),
      CONSTRAINT a_ibfk_7 FOREIGN KEY (x) REFERENCES a (x));
    RENAME TABLE a TO b`;
  const constraintNames = (model: ReturnType<typeof modelOf>) =>
    model.tables[0]!.constraints.map((item) => item.properties["name"]);
  assert.deepEqual(constraintNames(modelOf(script)), ["b_chk_7", "other", undefined, "b_ibfk_7"]);
  const keep = mysqlModel({ renameRule: (name) => name });
  assert.deepEqual(constraintNames(run(keep.toDatabaseSchema(parse(script)))), [
    "a_chk_7",
    "other",
    undefined,
    "a_ibfk_7",
  ]);
  // The old name is free again, the new one is taken.
  assert.deepEqual(codes(`${script}; CREATE TABLE z (x INT, CONSTRAINT b_chk_7 CHECK (x > 0))`), [
    "DuplicateConstraintName",
  ]);
  modelOf(`${script}; CREATE TABLE z (x INT, CONSTRAINT a_chk_7 CHECK (x > 0))`);
});

test("a rename that leaves a generated key under its old constraint name is refused", () => {
  // MySQL renames the constraint and not its index, which the model cannot express.
  assert.deepEqual(
    codes(`CREATE TABLE p (id INT NOT NULL PRIMARY KEY);
      CREATE TABLE a (p INT, CONSTRAINT a_ibfk_1 FOREIGN KEY (p) REFERENCES p (id));
      RENAME TABLE a TO b`),
    ["FormDependentIndexName"],
  );
});

test("RENAME TABLE checks its source and target", () => {
  const base = `CREATE TABLE a (x INT, CONSTRAINT a_chk_1 CHECK (x > 0));
    CREATE TABLE B (x INT, CONSTRAINT c_chk_1 CHECK (x > 0));
    CREATE VIEW v AS SELECT x FROM a;`;
  for (const [statement, code] of [
    ["RENAME TABLE n TO m", "UndeclaredTable"],
    ["RENAME TABLE v TO w", "WrongObjectKind"],
    ["RENAME TABLE a TO a", "RelationNameCollision"],
    ["RENAME TABLE a TO v", "RelationNameCollision"],
    ["RENAME TABLE a TO b", "CaseCollision"],
    ["RENAME TABLE a TO d.a", "UndeclaredNamespace"],
    ["RENAME TABLE a TO c", "DuplicateConstraintName"],
  ] as const) {
    assert.deepEqual(
      diagnosticsOf(`${base} ${statement}`).map((item) => [item.code, item.statement]),
      [[code, 3]],
      statement,
    );
  }
});

test("views keep their query after a DROP or RENAME of what they read", () => {
  const base = "CREATE TABLE a (x INT); CREATE VIEW v AS SELECT x FROM a;";
  const before = modelOf(base).views;
  for (const statement of ["DROP TABLE a", "RENAME TABLE a TO b"]) {
    assert.deepEqual(modelOf(`${base} ${statement}`).views, before, statement);
    // A new view is checked: `a` is gone.
    assert.deepEqual(codes(`${base} ${statement}; CREATE VIEW w AS SELECT x FROM a`), [
      "UnknownTable",
    ]);
  }
  assert.deepEqual(names(`${base} DROP VIEW v`), { tables: ["a"], views: [] });
});
