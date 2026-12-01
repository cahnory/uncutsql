import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { inlineReferencesMessage } from "../src/codecs/create-table/column-attributes.ts";
import { createTable, grammar, schema } from "../src/index.ts";
import type { ColumnAttribute, CreateTable, Statement, TableConstraint } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const tables = document(createTable, trivia);
const decode = (source: string): CreateTable => run(tables.decode(source));

/** decode → encode gives `expected`, which reads back to the same AST, also after JSON. */
const roundTrip = (source: string, expected: string): CreateTable => {
  const value = decode(source);
  const rendered = run(tables.encode(value));
  assert.equal(rendered, expected, source);
  assert.deepEqual(decode(rendered), value, source);
  assert.equal(run(tables.encode(JSON.parse(JSON.stringify(value)))), rendered, source);
  return value;
};

const failure = (source: string): string => {
  const result = run(Effect.result(tables.decode(source)));
  assert.ok(Result.isFailure(result), `${source} is accepted`);
  return String(result.failure);
};

/** The attributes of the only column of `CREATE TABLE t (a <type> …)`. */
const attributesOf = (definition: string): readonly ColumnAttribute[] => {
  const [column] = decode(`CREATE TABLE t (a ${definition})`).elements;
  assert.ok(column?._tag === "ColumnDefinition");
  return column.attributes;
};

const elementOf = (source: string): TableConstraint => {
  const [, element] = decode(`CREATE TABLE t (a INT, ${source})`).elements;
  assert.ok(element !== undefined && element._tag !== "ColumnDefinition");
  return element;
};

test("CREATE TABLE writes one element per line and its options after the list", () => {
  const value = roundTrip(
    "create table if not exists db.`t` (a int) engine=innodb, default charset utf8mb4 collate=UTF8MB4_BIN",
    "CREATE TABLE IF NOT EXISTS db.t (\n  a INT\n) ENGINE = InnoDB CHARACTER SET = utf8mb4 COLLATE = utf8mb4_bin",
  );
  assert.equal(value.database, "db");
  assert.deepEqual(value.options, [
    { _tag: "Engine" },
    { _tag: "CharacterSet", charset: "utf8mb4" },
    { _tag: "Collate", collation: "utf8mb4_bin" },
  ]);
});

test("the three DEFAULT forms stay distinct", () => {
  assert.deepEqual(attributesOf("INT DEFAULT 1"), [
    { _tag: "Default", literal: { _tag: "NumericLiteral", value: "1" } },
  ]);
  assert.deepEqual(attributesOf("INT DEFAULT (1)"), [
    { _tag: "Default", expression: { _tag: "NumericLiteral", value: "1" } },
  ]);
  assert.deepEqual(attributesOf("DATETIME DEFAULT CURRENT_TIMESTAMP"), [
    { _tag: "Default", now: 0 },
  ]);
  roundTrip("CREATE TABLE t (a INT DEFAULT 1)", "CREATE TABLE t (\n  a INT DEFAULT 1\n)");
  roundTrip("CREATE TABLE t (a INT DEFAULT (1))", "CREATE TABLE t (\n  a INT DEFAULT (1)\n)");
});

test("literal defaults: signed numbers, strings, booleans and NULL", () => {
  const literals = ["-1.5", "+2", "'x'", "TRUE", "false", "NULL"].map(
    (text) => attributesOf(`VARCHAR(3) DEFAULT ${text}`)[0],
  );
  assert.deepEqual(literals, [
    { _tag: "Default", literal: { _tag: "NumericLiteral", value: "-1.5" } },
    { _tag: "Default", literal: { _tag: "NumericLiteral", value: "2" } },
    { _tag: "Default", literal: { _tag: "StringLiteral", value: "x" } },
    { _tag: "Default", literal: { _tag: "BooleanLiteral", value: true } },
    { _tag: "Default", literal: { _tag: "BooleanLiteral", value: false } },
    { _tag: "Default", literal: { _tag: "NullLiteral" } },
  ]);
  assert.match(
    failure("CREATE TABLE t (d DATE DEFAULT DATE '2026-01-01')"),
    /typed literal default/,
  );
  assert.ok(failure("CREATE TABLE t (a INT DEFAULT a)").length > 0);
  assert.ok(failure("CREATE TABLE t (a INT DEFAULT 1 + 1)").length > 0);
});

test("now: every spelling is its precision, written as CURRENT_TIMESTAMP", () => {
  for (const [text, fsp] of [
    ["CURRENT_TIMESTAMP", 0],
    ["CURRENT_TIMESTAMP()", 0],
    ["NOW()", 0],
    ["now(3)", 3],
    ["LOCALTIME(6)", 6],
    ["localtimestamp", 0],
  ] as const) {
    assert.deepEqual(attributesOf(`DATETIME(6) DEFAULT ${text} ON UPDATE ${text}`), [
      { _tag: "Default", now: fsp },
      { _tag: "OnUpdate", now: fsp },
    ]);
  }
  roundTrip(
    "CREATE TABLE t (a DATETIME(3) DEFAULT now(3) ON UPDATE localtime(3))",
    "CREATE TABLE t (\n  a DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)\n)",
  );
  assert.ok(failure("CREATE TABLE t (a DATETIME DEFAULT NOW)").length > 0);
  assert.ok(failure("CREATE TABLE t (a DATETIME DEFAULT CURRENT_TIMESTAMP(7))").length > 0);
});

test("generated columns default to VIRTUAL and are written in full", () => {
  assert.deepEqual(attributesOf("INT AS (b + 1)"), [
    {
      _tag: "Generated",
      expression: {
        _tag: "BinaryExpression",
        left: { _tag: "ColumnReference", column: "b" },
        operator: "+",
        right: { _tag: "NumericLiteral", value: "1" },
      },
      storage: "VIRTUAL",
    },
  ]);
  roundTrip(
    "CREATE TABLE t (b INT, a INT AS (b) STORED NOT NULL, c INT GENERATED ALWAYS AS (b) UNIQUE)",
    "CREATE TABLE t (\n  b INT,\n  a INT GENERATED ALWAYS AS (b) STORED NOT NULL,\n  c INT GENERATED ALWAYS AS (b) VIRTUAL UNIQUE\n)",
  );
  assert.match(
    failure("CREATE TABLE t (a INT NOT NULL AS (1))"),
    /GENERATED ALWAYS AS directly after the type/,
  );
});

test("column keys, AUTO_INCREMENT and CHECK", () => {
  assert.deepEqual(
    attributesOf(
      "INT AUTO_INCREMENT KEY UNIQUE KEY CONSTRAINT c CHECK (a > 0) CONSTRAINT CHECK (a < 9)",
    ),
    [
      { _tag: "AutoIncrement" },
      { _tag: "PrimaryKey" },
      { _tag: "Unique" },
      {
        _tag: "Check",
        constraint: "c",
        expression: {
          _tag: "BinaryExpression",
          left: { _tag: "ColumnReference", column: "a" },
          operator: ">",
          right: { _tag: "NumericLiteral", value: "0" },
        },
      },
      {
        _tag: "Check",
        expression: {
          _tag: "BinaryExpression",
          left: { _tag: "ColumnReference", column: "a" },
          operator: "<",
          right: { _tag: "NumericLiteral", value: "9" },
        },
      },
    ],
  );
  roundTrip(
    "CREATE TABLE t (a INT AUTO_INCREMENT KEY UNIQUE KEY CONSTRAINT c CHECK (a > 0))",
    "CREATE TABLE t (\n  a INT AUTO_INCREMENT PRIMARY KEY UNIQUE CONSTRAINT c CHECK (a > 0)\n)",
  );
  assert.ok(failure("CREATE TABLE t (a INT CONSTRAINT c UNIQUE)").length > 0);
});

test("inline REFERENCES is rejected with its message", () => {
  assert.match(
    failure("CREATE TABLE c (p_id INT REFERENCES p (id))"),
    /inline REFERENCES is not supported/,
  );
  assert.ok(
    failure("CREATE TABLE c (p_id INT NOT NULL REFERENCES p (id) ON DELETE CASCADE)").includes(
      inlineReferencesMessage,
    ),
  );
});

test("INDEX names are required; UNIQUE names are optional", () => {
  assert.deepEqual(elementOf("INDEX i (a)"), {
    _tag: "Index",
    keyParts: [{ column: "a" }],
    name: "i",
  });
  assert.match(failure("CREATE TABLE t (a INT, INDEX (a))"), /an unnamed INDEX is not supported/);
  assert.match(failure("CREATE TABLE t (a INT, KEY (a))"), /an unnamed INDEX is not supported/);
  assert.deepEqual(elementOf("CONSTRAINT c UNIQUE INDEX u (a)"), {
    _tag: "Unique",
    constraint: "c",
    keyParts: [{ column: "a" }],
    name: "u",
  });
  assert.deepEqual(elementOf("UNIQUE (a)"), { _tag: "Unique", keyParts: [{ column: "a" }] });
  roundTrip(
    "CREATE TABLE t (a INT, key k (a), unique index u (a), constraint c unique (a))",
    "CREATE TABLE t (\n  a INT,\n  INDEX k (a),\n  UNIQUE KEY u (a),\n  CONSTRAINT c UNIQUE KEY (a)\n)",
  );
  assert.ok(failure("CREATE TABLE t (a INT, CONSTRAINT c INDEX i (a))").length > 0);
});

test("key parts: prefix lengths, functional expressions and order", () => {
  assert.deepEqual(elementOf("KEY k (a(10) DESC, (lower(b)) ASC, c)"), {
    _tag: "Index",
    keyParts: [
      { column: "a", length: 10, order: "DESC" },
      {
        expression: {
          _tag: "FunctionCall",
          arguments: [{ _tag: "ColumnReference", column: "b" }],
          name: "lower",
        },
        order: "ASC",
      },
      { column: "c" },
    ],
    name: "k",
  });
  roundTrip(
    "CREATE TABLE t (a TEXT, PRIMARY KEY (a(10) DESC, (a + 1)))",
    "CREATE TABLE t (\n  a TEXT,\n  PRIMARY KEY (a(10) DESC, (a + 1))\n)",
  );
  assert.ok(failure("CREATE TABLE t (a INT, KEY k (a(1.5)))").length > 0);
});

test("foreign keys require the referenced columns and accept four actions", () => {
  assert.deepEqual(
    elementOf(
      "CONSTRAINT fk FOREIGN KEY fk_idx (a) REFERENCES db.p (id) ON UPDATE SET NULL ON DELETE NO ACTION",
    ),
    {
      _tag: "ForeignKey",
      columns: ["a"],
      constraint: "fk",
      name: "fk_idx",
      onDelete: "NO ACTION",
      onUpdate: "SET NULL",
      referencedColumns: ["id"],
      referencedDatabase: "db",
      referencedTable: "p",
    },
  );
  roundTrip(
    "CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES p (id) ON UPDATE CASCADE ON DELETE RESTRICT)",
    "CREATE TABLE t (\n  a INT,\n  FOREIGN KEY (a) REFERENCES p (id) ON DELETE RESTRICT ON UPDATE CASCADE\n)",
  );
  assert.ok(failure("CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES p)").length > 0);
  assert.match(
    failure("CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES p (id) ON DELETE SET DEFAULT)"),
    /SET DEFAULT/,
  );
  assert.match(
    failure("CREATE TABLE t (a INT, FOREIGN KEY (a) REFERENCES p (id) MATCH SIMPLE)"),
    /MATCH/,
  );
});

test("ENGINE accepts InnoDB in any case and rejects other engines", () => {
  for (const spelling of ["InnoDB", "innodb", "'INNODB'", "`InnoDb`"]) {
    assert.deepEqual(decode(`CREATE TABLE t (a INT) ENGINE = ${spelling}`).options, [
      { _tag: "Engine" },
    ]);
  }
  assert.match(failure("CREATE TABLE t (a INT) ENGINE = MyISAM"), /ENGINE myisam/);
  assert.match(failure("CREATE TABLE t (a INT) ENGINE MEMORY"), /is not supported/);
});

test("out-of-scope forms are named errors", () => {
  const named: readonly (readonly [string, RegExp])[] = [
    ["CREATE TEMPORARY TABLE t (a INT)", /TEMPORARY/],
    ["CREATE TABLE t LIKE p", /LIKE/],
    ["CREATE TABLE t (LIKE p)", /LIKE/],
    ["CREATE TABLE t AS SELECT 1", /AS SELECT/],
    ["CREATE TABLE t (a INT) SELECT 1", /AS SELECT/],
    ["CREATE TABLE t (a INT) PARTITION BY HASH (a)", /PARTITION BY/],
    ["CREATE TABLE t (a INT) AUTO_INCREMENT = 5", /AUTO_INCREMENT table option/],
    ["CREATE TABLE t (a INT) COMMENT 'x'", /COMMENT table option/],
    ["CREATE TABLE t (a INT) ENGINE = InnoDB, ROW_FORMAT = DYNAMIC", /ROW_FORMAT/],
    ["CREATE TABLE t (a INT) TABLESPACE ts", /TABLESPACE/],
    ["CREATE TABLE t (a INT) INDEX DIRECTORY = '/x'", /INDEX DIRECTORY/],
    ["CREATE TABLE t (a INT, FULLTEXT KEY f (a))", /FULLTEXT/],
    ["CREATE TABLE t (a INT, SPATIAL INDEX s (a))", /SPATIAL/],
    ["CREATE TABLE t (a INT, INDEX i USING HASH (a))", /USING HASH \(InnoDB in MySQL/],
    ["CREATE TABLE t (a INT, UNIQUE u (a) USING HASH)", /USING HASH \(InnoDB in MySQL/],
    ["CREATE TABLE t (a INT, PRIMARY KEY (a) USING HASH)", /USING HASH \(InnoDB in MySQL/],
    ["CREATE TABLE t (a INT, INDEX USING BTREE (a))", /an unnamed INDEX/],
    ["CREATE TABLE t (a INT, KEY i USING BTREE (a) USING HASH)", /USING HASH/],
    ["CREATE TABLE t (a INT, KEY i (a) USING BTREE USING BTREE)", /a second USING/],
    ["CREATE TABLE t (a INT, KEY i (a) USING RTREE)", /USING RTREE/],
    ["CREATE TABLE t (a INT, INDEX i (a) KEY_BLOCK_SIZE = 8)", /KEY_BLOCK_SIZE/],
    ["CREATE TABLE t (a INT, INDEX i (a) INVISIBLE)", /INVISIBLE/],
    ["CREATE TABLE t (a INT, CHECK (a > 0) NOT ENFORCED)", /NOT ENFORCED/],
    ["CREATE TABLE t (a INT CHECK (a > 0) ENFORCED)", /ENFORCED/],
    ["CREATE TABLE t (a INT, PRIMARY KEY pk (a))", /index name after PRIMARY KEY/],
    ["CREATE TABLE t (a INT COMMENT 'x')", /COMMENT/],
    ["CREATE TABLE t (a INT VISIBLE)", /VISIBLE/],
    ["CREATE TABLE t (a INT COLUMN_FORMAT FIXED)", /COLUMN_FORMAT/],
    ["CREATE TABLE t (a INT STORAGE DISK)", /STORAGE/],
    ["CREATE TABLE t (a BIGINT SERIAL DEFAULT VALUE)", /SERIAL DEFAULT VALUE/],
    ["CREATE TABLE t (a VARCHAR(3) NOT NULL COLLATE utf8mb4_bin)", /COLLATE after a column/],
  ];
  for (const [source, message] of named) {
    const text = failure(source);
    assert.match(text, /is not supported/, source);
    assert.match(text, message, source);
  }
});

test("structural errors", () => {
  for (const source of [
    "CREATE TABLE t ()",
    "CREATE TABLE t (a INT,)",
    "CREATE TABLE a.b.c (a INT)",
    "CREATE TABLE t (a INT) ENGINE = InnoDB,",
    "CREATE TABLE t (select INT)",
  ]) {
    failure(source);
  }
});

test("the schema accepts empty statements and writes one statement per line", () => {
  const document_ = document(schema, trivia);
  const value: readonly Statement[] = run(
    document_.decode(";; CREATE DATABASE d ;CREATE TABLE d.t (a INT);"),
  );
  assert.equal(value.length, 2);
  assert.equal(run(document_.encode(value)), "CREATE DATABASE d;\nCREATE TABLE d.t (\n  a INT\n);");
  assert.match(
    String(
      run(Effect.result(document_.decode("CREATE TRIGGER x"))).pipe((result) =>
        Result.isFailure(result) ? result.failure : "",
      ),
    ),
    /other statements are not supported/,
  );
  assert.equal(grammar.schema, schema);
});
