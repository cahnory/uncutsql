import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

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
  assert.deepEqual(modelOf(script), modelOf(declared), script);

const columns = (script: string) => modelOf(script).tables[0]!.columns.map((column) => column.name);

const three = "CREATE TABLE t (a INT, b INT, c INT);";

test("every column action parses, formats and survives JSON", () => {
  for (const [source, expected] of [
    [
      "alter table d.t add column x int not null first, ADD COLUMN y text AFTER x",
      "ALTER TABLE d.t ADD COLUMN x INT NOT NULL FIRST, ADD COLUMN y TEXT AFTER x;",
    ],
    ["ALTER TABLE t MODIFY COLUMN a BIGINT AFTER `b c`", undefined],
    ["ALTER TABLE t CHANGE COLUMN a `select` INT FIRST", undefined],
    ["ALTER TABLE t DROP COLUMN a, RENAME COLUMN b TO c", undefined],
    ["ALTER TABLE t ALTER COLUMN a SET DEFAULT -1, ALTER COLUMN b DROP DEFAULT", undefined],
    ["ALTER TABLE t ALTER COLUMN a SET DEFAULT (b + 1)", undefined],
    ["ALTER TABLE t CHARSET latin1", "ALTER TABLE t DEFAULT CHARACTER SET = latin1;"],
    ["ALTER TABLE t DEFAULT CHARACTER SET = ascii COLLATE = ascii_bin, DROP COLUMN a", undefined],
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

test("the actions that are not read are named", () => {
  for (const [source, subject] of [
    [
      "ALTER TABLE t DROP CONSTRAINT c",
      /^ALTER TABLE … DROP CONSTRAINT at 1:15 is not supported yet/,
    ],
    ["ALTER TABLE t DROP COLUMN a, ENGINE = InnoDB", /^ALTER TABLE … ENGINE at 1:30/],
    ["ALTER TABLE t RENAME TO u", /^ALTER TABLE … RENAME TO/],
    ["ALTER TABLE t ADD COLUMN (a INT)", /^ADD COLUMN \(…\)/],
    ["ALTER TABLE t DROP COLUMN IF EXISTS a", /^DROP COLUMN IF EXISTS/],
    ["ALTER TABLE t DROP COLUMN a CASCADE", /^DROP COLUMN … CASCADE/],
    ["ALTER TABLE t ALTER COLUMN a SET INVISIBLE", /^ALTER COLUMN … SET INVISIBLE/],
    ["ALTER TABLE t ALTER COLUMN a SET DEFAULT CURRENT_TIMESTAMP", /literal or \(expression\)/],
    ["ALTER TABLE t", /ALTER TABLE action/],
  ] as const) {
    const result = run(Effect.result(dialect.parse(source)));
    assert.ok(Result.isFailure(result), source);
    assert.match(result.failure.message, subject, source);
  }
});

test("columns are placed as MySQL does", () => {
  for (const [actions, expected] of [
    ["ADD COLUMN x INT", "a b c x"],
    ["ADD COLUMN x INT FIRST, ADD COLUMN y INT AFTER x", "x y a b c"],
    ["MODIFY COLUMN c INT FIRST", "c a b"],
    ["CHANGE COLUMN a z INT AFTER c, ADD COLUMN y INT, ADD COLUMN x INT FIRST", "x b c z y"],
    ["ADD COLUMN y INT AFTER c, MODIFY COLUMN c INT FIRST", "c a b y"],
    ["RENAME COLUMN a TO z, ADD COLUMN y INT AFTER z", "z y b c"],
    ["RENAME COLUMN a TO b, RENAME COLUMN b TO a", "b a c"],
    ["DROP COLUMN a, ADD COLUMN a INT", "b c a"],
    ["DROP COLUMN a, DROP COLUMN b, DROP COLUMN c, ADD COLUMN d INT", "d"],
  ] as const) {
    assert.equal(columns(`${three} ALTER TABLE t ${actions}`).join(" "), expected, actions);
  }
});

test("definitions replace columns and add their keys", () => {
  same(
    `CREATE TABLE t (a INT PRIMARY KEY, b INT CHECK (b > 0), c INT DEFAULT 1, d INT);
     ALTER TABLE t MODIFY COLUMN a BIGINT, MODIFY COLUMN b BIGINT, ALTER COLUMN c DROP DEFAULT,
       ALTER COLUMN d SET DEFAULT (c + 1), ADD COLUMN u INT UNIQUE, ADD COLUMN k INT CHECK (k > 0)`,
    `CREATE TABLE t (a BIGINT NOT NULL PRIMARY KEY, b BIGINT CHECK (b > 0), c INT,
       d INT DEFAULT (c + 1), u INT UNIQUE, k INT CHECK (k > 0))`,
  );
  // A second UNIQUE of a column takes the next free name.
  assert.deepEqual(
    modelOf(
      "CREATE TABLE t (a INT UNIQUE); ALTER TABLE t MODIFY COLUMN a INT UNIQUE",
    ).tables[0]!.indexes!.map((index) => index.name),
    ["a", "a_2"],
  );
});

test("DROP COLUMN leaves indexes and takes the CHECKs that read only it", () => {
  same(
    `CREATE TABLE t (a INT, b INT CHECK (b > 0), c INT, PRIMARY KEY (a, c), KEY ab (a, b),
       KEY kb (b), CONSTRAINT ck CHECK (b < 9), CONSTRAINT other CHECK (c > 0));
     ALTER TABLE t DROP COLUMN b;
     CREATE TABLE u (x INT, CONSTRAINT ck CHECK (x > 0))`,
    `CREATE TABLE t (a INT NOT NULL, c INT NOT NULL, PRIMARY KEY (a, c), KEY ab (a),
       CONSTRAINT other CHECK (c > 0));
     CREATE TABLE u (x INT, CONSTRAINT ck CHECK (x > 0))`,
  );
});

test("a key stays on the first column that was its column or is added under its name", () => {
  const base = "CREATE TABLE t (a INT, b INT, KEY k (a, b));";
  for (const [actions, declared] of [
    ["DROP COLUMN a, ADD COLUMN a INT", "b INT, a INT, KEY k (a, b)"],
    ["RENAME COLUMN a TO c, ADD COLUMN a INT", "c INT, b INT, a INT, KEY k (c, b)"],
    ["RENAME COLUMN a TO c, ADD COLUMN a INT FIRST", "a INT, c INT, b INT, KEY k (a, b)"],
    ["DROP COLUMN a, RENAME COLUMN b TO a", "a INT, KEY k (a)"],
  ] as const) {
    same(`${base} ALTER TABLE t ${actions}`, `CREATE TABLE t (${declared})`);
  }
  assert.deepEqual(
    diagnosticsOf(`${base} ALTER TABLE t DROP COLUMN a, ADD COLUMN a TEXT`).map(
      (item) => item.code,
    ),
    ["IncompatibleChange"],
  );
});

test("renames carry into indexes and foreign keys, and views keep their queries", () => {
  const model = modelOf(
    `CREATE TABLE p (id INT PRIMARY KEY, up INT, KEY up (up),
       CONSTRAINT own FOREIGN KEY (up) REFERENCES p (id));
     CREATE TABLE c (p INT, KEY p (p), CONSTRAINT c_p FOREIGN KEY (p) REFERENCES p (id));
     CREATE VIEW v AS SELECT id FROM p;
     ALTER TABLE p RENAME COLUMN id TO ident, CHANGE COLUMN up parent INT`,
  );
  assert.deepEqual(
    model,
    modelOf(
      `CREATE TABLE p (ident INT NOT NULL PRIMARY KEY, parent INT, KEY up (parent),
         CONSTRAINT own FOREIGN KEY (parent) REFERENCES p (ident));
       CREATE TABLE c (p INT, KEY p (p), CONSTRAINT c_p FOREIGN KEY (p) REFERENCES p (ident));
       CREATE VIEW v AS SELECT id FROM p`,
    ),
  );
  // An expression redefined by the same statement may follow a rename.
  same(
    `CREATE TABLE t (a INT, g INT AS (a + 1));
     ALTER TABLE t RENAME COLUMN a TO z, MODIFY COLUMN g INT AS (z + 1)`,
    "CREATE TABLE t (z INT, g INT AS (z + 1))",
  );
  // A change of case only renames nothing that expressions read.
  assert.deepEqual(
    columns("CREATE TABLE t (a INT, CHECK (a > 0)); ALTER TABLE t RENAME COLUMN a TO A"),
    ["A"],
  );
});

test("the default charset applies to the definitions of the statement and later ones", () => {
  same(
    `CREATE TABLE t (a TEXT) CHARACTER SET utf8mb4;
     ALTER TABLE t ADD COLUMN b TEXT, DEFAULT CHARACTER SET = ascii;
     ALTER TABLE t ADD COLUMN c TEXT`,
    `CREATE TABLE t (a TEXT CHARACTER SET utf8mb4, b TEXT, c TEXT) CHARACTER SET ascii`,
  );
  same(
    `CREATE TABLE t (a TEXT);
     ALTER TABLE t DEFAULT CHARACTER SET ascii, MODIFY COLUMN a TEXT`,
    "CREATE TABLE t (a TEXT) CHARACTER SET ascii",
  );
});

test("each precondition failure carries its code and statement", () => {
  const base = "CREATE TABLE t (a INT, b INT);";
  const cases: readonly (readonly [string, string, RegExp])[] = [
    ["ALTER TABLE t DROP COLUMN z", "UndeclaredColumn", /^ALTER TABLE t DROP COLUMN z: column z/],
    ["ALTER TABLE t MODIFY COLUMN z INT", "UndeclaredColumn", /MODIFY COLUMN z/],
    ["ALTER TABLE t CHANGE COLUMN z y INT", "UndeclaredColumn", /CHANGE COLUMN z/],
    ["ALTER TABLE t RENAME COLUMN z TO y", "UndeclaredColumn", /RENAME COLUMN z TO y/],
    ["ALTER TABLE t ALTER COLUMN z DROP DEFAULT", "UndeclaredColumn", /ALTER COLUMN z/],
    ["ALTER TABLE t DROP COLUMN a, MODIFY COLUMN a INT", "UndeclaredColumn", /earlier action/],
    ["ALTER TABLE t ADD COLUMN x INT AFTER z", "UndeclaredColumn", /AFTER names z/],
    ["ALTER TABLE t DROP COLUMN a, ADD COLUMN x INT AFTER a", "UndeclaredColumn", /AFTER names a/],
    ["ALTER TABLE t ADD COLUMN x INT DEFAULT (z)", "UndeclaredColumn", /reads z/],
    ["ALTER TABLE t ADD COLUMN A INT", "DuplicateColumn", /ADD COLUMN A: column A already/],
    ["ALTER TABLE t CHANGE COLUMN a b INT", "DuplicateColumn", /CHANGE COLUMN a/],
    ["ALTER TABLE t RENAME COLUMN a TO b", "DuplicateColumn", /RENAME COLUMN a TO b/],
    ["ALTER TABLE t DROP COLUMN a, DROP COLUMN b", "IncompatibleChange", /without a column/],
    ["ALTER TABLE t ADD COLUMN x INT AUTO_INCREMENT", "AutoIncrementNotKey", /^ALTER TABLE t: /],
    ["ALTER TABLE t DEFAULT CHARACTER SET nope", "InvalidCharset", /DEFAULT CHARACTER SET/],
    ["ALTER TABLE z DROP COLUMN a", "UndeclaredTable", /^ALTER TABLE z DROP COLUMN a: table z/],
  ];
  for (const [statement, code, message] of cases) {
    const found = diagnosticsOf(`${base} ${statement}`);
    assert.deepEqual(
      found.map((item) => [item.code, item.statement]),
      [[code, 1]],
      statement,
    );
    assert.match(found[0]!.message, message, statement);
  }
});

test("a column that something uses is not dropped, nor renamed under an expression", () => {
  const cases: readonly (readonly [string, string])[] = [
    [
      "CREATE TABLE t (a INT, b INT, CHECK (a > b))",
      "DROP COLUMN a, DROP COLUMN b, ADD COLUMN c INT",
    ],
    ["CREATE TABLE t (a INT, b INT, CHECK (a > 0))", "RENAME COLUMN a TO z"],
    ["CREATE TABLE t (a INT, g INT AS (a))", "DROP COLUMN a"],
    ["CREATE TABLE t (a INT, g INT AS (a))", "RENAME COLUMN a TO z"],
    ["CREATE TABLE t (a INT, d INT DEFAULT (a))", "DROP COLUMN a"],
    ["CREATE TABLE t (a INT, b INT, KEY f ((a + 1)))", "RENAME COLUMN a TO z"],
    [
      "CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE t (a INT, b INT, KEY a (a), CONSTRAINT f FOREIGN KEY (a) REFERENCES p (id))",
      "DROP COLUMN a",
    ],
    [
      "CREATE TABLE t (a INT PRIMARY KEY, b INT); CREATE TABLE c (x INT, KEY x (x), CONSTRAINT f FOREIGN KEY (x) REFERENCES t (a))",
      "DROP COLUMN a",
    ],
  ];
  for (const [setup, actions] of cases) {
    const found = diagnosticsOf(`${setup}; ALTER TABLE t ${actions}`);
    assert.ok(found.length > 0, actions);
    for (const item of found) {
      assert.equal(item.code, "DependentObject", `${setup}: ${item.message}`);
      assert.equal(item.statement, setup.split(";").length, setup);
    }
  }
});

test("changes the server refuses on a column are IncompatibleChange", () => {
  for (const [setup, actions] of [
    ["CREATE TABLE t (a INT PRIMARY KEY)", "MODIFY COLUMN a INT NULL"],
    ["CREATE TABLE t (a INT PRIMARY KEY)", "ADD COLUMN b INT PRIMARY KEY"],
    ["CREATE TABLE t (a INT, g INT AS (a))", "MODIFY COLUMN g INT"],
    ["CREATE TABLE t (a INT, g INT AS (a))", "ALTER COLUMN g SET DEFAULT 1"],
    ["CREATE TABLE t (a TEXT)", "DEFAULT CHARACTER SET ascii"],
  ] as const) {
    assert.deepEqual(
      diagnosticsOf(`${setup}; ALTER TABLE t ${actions}`).map((item) => item.code),
      ["IncompatibleChange"],
      actions,
    );
  }
});

test("a statement applies whole or not at all, and one mistake gives one diagnostic", () => {
  assert.deepEqual(
    diagnosticsOf(
      `CREATE TABLE t (a INT);
       ALTER TABLE t ADD COLUMN b INT, DROP COLUMN z;
       ALTER TABLE t DROP COLUMN b`,
    ).map((item) => item.statement),
    [1],
  );
  assert.deepEqual(
    diagnosticsOf("ALTER TABLE t ADD COLUMN b INT; ALTER TABLE t DROP COLUMN b").map(
      (item) => item.statement,
    ),
    [0],
  );
});

test("constraint names of added and dropped column CHECKs are claimed and freed", () => {
  assert.deepEqual(
    diagnosticsOf(
      `CREATE TABLE u (x INT, CONSTRAINT ck CHECK (x > 0)); CREATE TABLE t (a INT);
       ALTER TABLE t ADD COLUMN b INT CONSTRAINT ck CHECK (b > 0)`,
    ).map((item) => item.code),
    ["DuplicateConstraintName"],
  );
  modelOf(
    `CREATE TABLE t (a INT, b INT CONSTRAINT ck CHECK (b > 0)); ALTER TABLE t DROP COLUMN b;
     CREATE TABLE u (x INT, CONSTRAINT ck CHECK (x > 0))`,
  );
});

test("a generated key whose name follows the column is reported after a rename", () => {
  // The server keeps the index name `a`; the model would derive `z`.
  assert.deepEqual(
    diagnosticsOf(
      `CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES p (id));
       ALTER TABLE t RENAME COLUMN a TO z`,
    ).map((item) => [item.code, item.statement]),
    [["FormDependentIndexName", 2]],
  );
});

test("a table CHECK that reads only a dropped column goes with it under the MySQL profile", () => {
  // modelOf throws on any diagnostic, so a returned model means no diagnostics.
  const model = modelOf(
    "CREATE TABLE t (a INT, b INT, CONSTRAINT ck CHECK (b > 0)); ALTER TABLE t DROP COLUMN b",
  );
  assert.deepEqual(
    model.tables[0]!.constraints.filter((item) => item.kind === "Check"),
    [],
  );
});
