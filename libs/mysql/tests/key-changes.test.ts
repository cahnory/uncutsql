import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffStructures } from "@uncutsql/core";
import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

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

const same = (script: string, declared: string) =>
  assert.deepEqual(
    run(diffStructures(dialect, modelOf(declared), modelOf(script))).changes,
    [],
    script,
  );

const table = (script: string, name = "t") =>
  modelOf(script).tables.find((item) => item.name === name)!;

const indexNames = (script: string) => (table(script).indexes ?? []).map((index) => index.name);

const constraintNames = (script: string) =>
  table(script).constraints.flatMap((item) =>
    item.properties["name"] === undefined ? [] : [item.properties["name"]],
  );

const parent = "CREATE TABLE p (id INT PRIMARY KEY, u INT, k INT, UNIQUE KEY pu (u));";

test("every key and constraint action parses, formats and survives JSON", () => {
  for (const [source, expected] of [
    ["alter table t add primary key (a, b desc)", "ALTER TABLE t ADD PRIMARY KEY (a, b DESC);"],
    ["ALTER TABLE t ADD CONSTRAINT x PRIMARY KEY (a)", undefined],
    ["ALTER TABLE t ADD KEY i (a(3))", "ALTER TABLE t ADD INDEX i (a(3));"],
    ["ALTER TABLE t ADD UNIQUE (a)", "ALTER TABLE t ADD UNIQUE KEY (a);"],
    ["ALTER TABLE t ADD CONSTRAINT c UNIQUE KEY u ((a + 1))", undefined],
    ["ALTER TABLE t ADD CHECK (a > 0), ADD CONSTRAINT c CHECK (FALSE)", undefined],
    [
      "ALTER TABLE t ADD FOREIGN KEY ix (a) REFERENCES d.p (id) ON DELETE SET NULL, ADD CONSTRAINT f FOREIGN KEY (b) REFERENCES p (id)",
      undefined,
    ],
    ["ALTER TABLE t DROP PRIMARY KEY, DROP KEY i", "ALTER TABLE t DROP PRIMARY KEY, DROP INDEX i;"],
    ["ALTER TABLE t DROP FOREIGN KEY f, DROP CHECK c, DROP INDEX `PRIMARY`", undefined],
    ["ALTER TABLE t RENAME KEY i TO `select`", "ALTER TABLE t RENAME INDEX i TO `select`;"],
  ] as const) {
    const value = parse(source);
    const text = run(dialect.format!(value));
    if (expected !== undefined) {
      assert.equal(text, expected, source);
    }
    assert.deepEqual(parse(text), value, source);
    assert.equal(run(dialect.format!(JSON.parse(JSON.stringify(value)))), text, source);
  }
});

test("added constraints take the names the server gives them", () => {
  const checks = `CREATE TABLE t (a INT, b INT, CHECK (a > 0), CHECK (b > 0));
    ALTER TABLE t DROP CHECK t_chk_1;
    ALTER TABLE t ADD CHECK (a > 1)`;
  assert.deepEqual(constraintNames(checks), ["t_chk_2", "t_chk_3"]);
  same(
    checks,
    "CREATE TABLE t (a INT, b INT, CONSTRAINT t_chk_2 CHECK (b > 0), CONSTRAINT t_chk_3 CHECK (a > 1))",
  );
  same(
    `CREATE TABLE t (a INT, CONSTRAINT t_chk_7 CHECK (a > 0));
     ALTER TABLE t ADD CHECK (a > 2), ADD CONSTRAINT t_chk_20 CHECK (a > 3)`,
    "CREATE TABLE t (a INT, CONSTRAINT t_chk_7 CHECK (a > 0), CONSTRAINT t_chk_8 CHECK (a > 2), CONSTRAINT t_chk_20 CHECK (a > 3))",
  );
});

test("an added foreign key gets MySQL's index, which stays when the key goes", () => {
  const added = `${parent} CREATE TABLE t (a INT, b INT);
    ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES p (id), ADD CONSTRAINT f FOREIGN KEY (b) REFERENCES p (u)`;
  same(
    added,
    `${parent} CREATE TABLE t (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id), CONSTRAINT f FOREIGN KEY (b) REFERENCES p (u))`,
  );
  const dropped = `${added}; ALTER TABLE t DROP FOREIGN KEY f`;
  assert.deepEqual(indexNames(dropped), ["f"]);
  // A later covering key replaces the index, which MySQL still holds as generated.
  assert.deepEqual(indexNames(`${dropped}; ALTER TABLE t ADD KEY x (b, a)`), ["x"]);
  assert.deepEqual(indexNames(`${dropped}; CREATE INDEX x ON t (b)`), ["x"]);
  // Renamed, it is an ordinary index.
  assert.deepEqual(
    indexNames(`${dropped}; ALTER TABLE t RENAME INDEX f TO z; ALTER TABLE t ADD KEY x (b)`),
    ["z", "x"],
  );
  assert.deepEqual(indexNames(`${dropped}; ALTER TABLE t DROP INDEX f`), []);
  assert.deepEqual(indexNames(`${added}; ALTER TABLE t DROP FOREIGN KEY f, DROP INDEX f`), []);
});

test("a foreign key whose derived name moves keeps its name and its index", () => {
  const script = `${parent} CREATE TABLE t (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id), FOREIGN KEY (b) REFERENCES p (id));
    ALTER TABLE t DROP FOREIGN KEY t_ibfk_1`;
  assert.deepEqual(constraintNames(script), ["t_ibfk_2"]);
  assert.deepEqual(indexNames(script).toSorted(), ["a", "b"]);
});

test("an unnamed foreign key is numbered after those the statement drops, an unnamed CHECK is not", () => {
  same(
    `${parent} CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES p (id), CHECK (a > 0));
     ALTER TABLE t DROP FOREIGN KEY t_ibfk_1, ADD FOREIGN KEY (a) REFERENCES p (u), DROP CHECK t_chk_1, ADD CHECK (a > 1)`,
    `${parent} CREATE TABLE t (a INT, CONSTRAINT t_ibfk_2 FOREIGN KEY (a) REFERENCES p (u), KEY a (a), CHECK (a > 1))`,
  );
});

test("drop guards replay as checks that the drop removes", () => {
  same(
    `CREATE TABLE t (a INT, b INT); CREATE TABLE u (a INT);
     ALTER TABLE u ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE);
     ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_2 CHECK (b IS NULL);
     DROP TABLE u; ALTER TABLE t DROP COLUMN b`,
    "CREATE TABLE t (a INT)",
  );
});

test("an index is dropped only while another serves each foreign key", () => {
  const start = `${parent} CREATE TABLE t (a INT, KEY i (a), CONSTRAINT f FOREIGN KEY (a) REFERENCES p (u));`;
  for (const script of [
    "ALTER TABLE t DROP INDEX i, ADD KEY j (a, a)",
    "ALTER TABLE t DROP FOREIGN KEY f, DROP INDEX i",
    "ALTER TABLE p DROP INDEX pu, ADD UNIQUE KEY pv (u)",
  ]) {
    modelOf(`${start} ${script}`);
  }
  for (const [script, message] of [
    ["ALTER TABLE t DROP INDEX i", /DROP INDEX i: foreign key f needs the index/],
    [
      "ALTER TABLE p DROP INDEX pu, ADD KEY pv (u)",
      /foreign key f of table t references the key, and no other unique key serves it/,
    ],
  ] as const) {
    const [first, ...rest] = diagnosticsOf(`${start} ${script}`);
    assert.deepEqual(rest, []);
    assert.equal(first!.code, "DependentObject");
    assert.equal(first!.statement, 2);
    assert.match(first!.message, message);
  }
});

test("a key or constraint action whose precondition fails is refused at its statement", () => {
  const start = `${parent} CREATE TABLE t (a INT PRIMARY KEY, b INT, KEY i (b), CONSTRAINT c CHECK (b > 0));
    CREATE TABLE o (a INT, CONSTRAINT taken CHECK (a > 0));`;
  for (const [actions, code] of [
    ["ADD PRIMARY KEY (b)", "IncompatibleChange"],
    ["ADD KEY i (a)", "DuplicateIndex"],
    ["ADD KEY j (z)", "UndeclaredColumn"],
    ["ADD CHECK (z > 0)", "UndeclaredColumn"],
    ["ADD CONSTRAINT c CHECK (a > 0)", "DuplicateConstraintName"],
    ["ADD CONSTRAINT taken CHECK (a > 0)", "DuplicateConstraintName"],
    ["ADD FOREIGN KEY (b) REFERENCES missing (id)", "UndeclaredTable"],
    ["ADD FOREIGN KEY (b) REFERENCES p (z)", "UndeclaredColumn"],
    ["ADD FOREIGN KEY (b) REFERENCES p (k)", "MissingReferencedKey"],
    ["ADD CONSTRAINT m FOREIGN KEY (a, b) REFERENCES p (id)", "IncompatibleChange"],
    ["DROP INDEX j", "UndeclaredIndex"],
    ["DROP INDEX i, RENAME INDEX i TO j", "UndeclaredIndex"],
    ["RENAME INDEX i TO `PRIMARY`", "ReservedIndexName"],
    ["DROP FOREIGN KEY c", "UndeclaredConstraint"],
    ["DROP CHECK d", "UndeclaredConstraint"],
    ["DROP PRIMARY KEY, DROP PRIMARY KEY", "UndeclaredConstraint"],
  ] as const) {
    const found = diagnosticsOf(`${start} ALTER TABLE t ${actions}`);
    assert.equal(found[0]?.code, code, `${actions}: ${JSON.stringify(found)}`);
    assert.equal(found[0]?.statement, 3, actions);
  }
});

test("a foreign key name is not re-created in the statement that drops it", () => {
  const [first] = diagnosticsOf(
    `${parent} CREATE TABLE t (a INT, CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id));
     ALTER TABLE t DROP FOREIGN KEY f, ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES p (u)`,
  );
  assert.equal(first!.code, "DuplicateConstraintName");
});

test("a missing foreign-key parent is identified by the diagnostic's missing field, additively", () => {
  const full = (text: string) => {
    const result = run(Effect.result(dialect.toDatabaseSchema(parse(text))));
    assert.ok(Result.isFailure(result), `${text} is accepted`);
    return (result.failure as SchemaDiffError).diagnostics;
  };
  const start = `${parent} CREATE TABLE t (a INT PRIMARY KEY, b INT)`;
  // The owner, code, message and folded column are unchanged; `missing` names the parent the
  // statement refers to from its own table (ADR 0037 Decision 3).
  assert.deepEqual(full(`${start}; ALTER TABLE t ADD FOREIGN KEY (b) REFERENCES missing (id)`), [
    {
      code: "UndeclaredTable",
      message:
        "ALTER TABLE t ADD FOREIGN KEY: table missing is not declared by an earlier statement",
      missing: { table: { name: "missing" } },
      side: "after",
      statement: 2,
      table: { name: "t" },
    },
  ]);
  assert.deepEqual(full(`${start}; ALTER TABLE t ADD FOREIGN KEY (b) REFERENCES p (z)`), [
    {
      code: "UndeclaredColumn",
      column: "z",
      message: "ALTER TABLE t ADD FOREIGN KEY: z is not a column of p",
      missing: { column: "z", table: { name: "p" } },
      side: "after",
      statement: 2,
      table: { name: "t" },
    },
  ]);
  // A qualified parent keeps its database in the identity.
  assert.deepEqual(
    full(
      `CREATE DATABASE db; ${parent.replace("CREATE TABLE p", "CREATE TABLE db.p")} CREATE TABLE db.t (a INT PRIMARY KEY, b INT); ALTER TABLE db.t ADD FOREIGN KEY (b) REFERENCES p (z)`,
    )[0]?.missing,
    { column: "z", table: { name: "p", schema: "db" } },
  );
});

test("the normal form folds names and forms, and nothing else", () => {
  const written = `${parent} CREATE TABLE t (a INT CHECK (a > 0), KEY ix (a),
    CONSTRAINT t_ibfk_1 FOREIGN KEY (a) REFERENCES p (id))`;
  const short = `${parent} CREATE TABLE t (a INT, CHECK (a > 0), FOREIGN KEY ix (a) REFERENCES p (id))`;
  same(written, short.replace("CHECK (a > 0)", "CONSTRAINT t_chk_1 CHECK (a > 0)"));
  for (const other of [
    written.replace("KEY ix", "KEY iy"),
    written.replace("t_ibfk_1", "t_ibfk_2"),
    written.replace("REFERENCES p (id)", "REFERENCES p (id) ON DELETE CASCADE"),
  ]) {
    assert.notDeepEqual(
      run(diffStructures(dialect, modelOf(written), modelOf(other))).changes,
      [],
      other,
    );
  }
});
