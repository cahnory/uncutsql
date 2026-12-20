import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import { assertIndependent, captureIsolation } from "@uncutsql/conformance";
import { grammar as mysql, mysqlGrammar } from "@uncutsql/mysql";
import type {
  CheckAttribute,
  ColumnAttribute,
  ColumnDefinition,
  Expression,
  KeyPart,
} from "@uncutsql/mysql";
import { mysqlLexicon } from "@uncutsql/mysql/tokens";

import {
  externalTableMessage,
  functionalKeyPartMessage,
  generatedColumnMessage,
  jsonTypeMessage,
  mariadbOnlyTypeMessage,
  namedColumnCheckMessage,
  secondColumnCheckMessage,
} from "../src/grammar.ts";
import { grammar, mariadbGrammar, schema } from "../src/index.ts";
import type { MariadbGrammar } from "../src/index.ts";
import { nonReservedKeywords, reservedKeywords } from "../src/lexer/keywords.ts";
import { mariadbCommentMessage } from "../src/lexer/trivia.ts";

type Field = keyof MariadbGrammar;

const decode = <A>(codec: Codec<A>, source: string) =>
  Effect.runSync(Effect.result(document(codec).decode(source)));

const encode = <A>(codec: Codec<A>, value: A) =>
  Effect.runSync(Effect.result(document(codec).encode(value)));

const accepted = <A>(codec: Codec<A>, source: string): A => {
  const result = decode(codec, source);
  assert.ok(Result.isSuccess(result), source);
  return result.success;
};

const refused = <A>(codec: Codec<A>, source: string): ParseError => {
  const result = decode(codec, source);
  assert.ok(Result.isFailure(result), source);
  assert.ok(result.failure instanceof ParseError, source);
  return result.failure;
};

/** Asserts a committed error with `message` at the first `at` in `source`. */
const refusedAt = <A>(codec: Codec<A>, source: string, at: string, message: string) => {
  const error = refused(codec, source);
  assert.equal(error.committed, true, source);
  assert.equal(error.offset, source.indexOf(at), source);
  assert.deepEqual(error.expected, [message], source);
};

/** Formats `source` with `codec`: decode, then encode. */
const format = <A>(codec: Codec<A>, source: string): string => {
  const written = encode(codec, accepted(codec, source));
  assert.ok(Result.isSuccess(written), source);
  return written.success;
};

/**
 * The forms the MariaDB subset rejects with a committed, named error, by row or probe: the grammar
 * field, the source MySQL's grammar reads, where the error is and its message.
 */
const rejections: Readonly<Record<string, readonly (readonly [Field, string, string, string])[]>> =
  {
    "MYF-03 (external tables)": [
      [
        "declareExternalTable",
        "DECLARE EXTERNAL TABLE app.t (id INT)",
        "DECLARE",
        externalTableMessage,
      ],
      ["schema", "DECLARE EXTERNAL TABLE app.t (id INT)", "DECLARE", externalTableMessage],
    ],
    "P11 (generated columns)": [
      [
        "createTable",
        "CREATE TABLE t (a INT, b INT AS (a) STORED NOT NULL)",
        "NOT NULL",
        generatedColumnMessage,
      ],
      [
        "columnDefinition",
        "b INT GENERATED ALWAYS AS (a) VIRTUAL NULL",
        "NULL",
        generatedColumnMessage,
      ],
      ["tableElement", "b INT AS (a) UNIQUE PRIMARY KEY", "PRIMARY", generatedColumnMessage],
      ["schema", "CREATE TABLE t (a INT, b INT AS (a) /* c */ KEY)", "KEY", generatedColumnMessage],
    ],
    "P12 (column checks)": [
      [
        "createTable",
        "CREATE TABLE t (a INT CONSTRAINT c CHECK (a > 0))",
        "CONSTRAINT",
        namedColumnCheckMessage,
      ],
      [
        "columnDefinition",
        "a INT NOT NULL CONSTRAINT CHECK (a)",
        "CONSTRAINT",
        namedColumnCheckMessage,
      ],
      ["columnAttribute", "CONSTRAINT `c` CHECK (a)", "CONSTRAINT", namedColumnCheckMessage],
      [
        "createTable",
        "CREATE TABLE t (a INT CHECK (a > 0) CHECK (a < 9))",
        "CHECK (a <",
        secondColumnCheckMessage,
      ],
      ["columnDefinition", "a INT CHECK (a) NOT NULL check (a)", "check", secondColumnCheckMessage],
    ],
    "row 17 (functional key parts)": [
      ["createIndex", "CREATE INDEX i ON t ((a + 1))", "(a +", functionalKeyPartMessage],
      [
        "createIndex",
        "CREATE UNIQUE INDEX i ON t (a, (a + 1) DESC)",
        "(a +",
        functionalKeyPartMessage,
      ],
      [
        "createTable",
        "CREATE TABLE t (a INT, INDEX i ((a + 1)))",
        "(a +",
        functionalKeyPartMessage,
      ],
      [
        "createTable",
        "CREATE TABLE t (a INT, PRIMARY KEY ((a + 1)))",
        "(a +",
        functionalKeyPartMessage,
      ],
      ["tableElement", "UNIQUE KEY u (a, /* c */ (a + 1))", "(a +", functionalKeyPartMessage],
    ],
    "row 2 (/*M!)": [
      [
        "schema",
        "CREATE DATABASE d; /*M!100000 CREATE TABLE t (a INT) */",
        "/*M!",
        mariadbCommentMessage,
      ],
      ["expression", "a + /*M! 1 + */ 1", "/*M!", mariadbCommentMessage],
    ],
    "row 9 (JSON)": [
      ["typeName", "JSON", "JSON", jsonTypeMessage],
      ["createTable", "CREATE TABLE t (a INT, doc json NOT NULL)", "json", jsonTypeMessage],
      ["tableElement", "doc JSON", "JSON", jsonTypeMessage],
      ["schema", "CREATE DATABASE d; CREATE TABLE t (doc JSON)", "JSON", jsonTypeMessage],
    ],
  };

test("each rejected form is a committed, named error, and MySQL's grammar reads it", () => {
  for (const cases of Object.values(rejections)) {
    for (const [field, source, at, message] of cases) {
      refusedAt(grammar[field] as Codec<unknown>, source, at, message);
      accepted(mysql[field] as Codec<unknown>, source);
    }
  }
});

test("row 8: UUID, INET4 and INET6 are rejected by name, where MySQL reads no type", () => {
  for (const [field, source, at, name] of [
    ["typeName", "UUID", "UUID", "UUID"],
    ["createTable", "CREATE TABLE t (a INET4)", "INET4", "INET4"],
    ["columnDefinition", "a inet6 NOT NULL", "inet6", "INET6"],
  ] as const) {
    refusedAt(grammar[field] as Codec<unknown>, source, at, mariadbOnlyTypeMessage(name));
    assert.notDeepEqual(refused(mysql[field] as Codec<unknown>, source).expected, [
      mariadbOnlyTypeMessage(name),
    ]);
  }
});

test("row 11: CAST takes no JSON, REAL or YEAR, and FLOAT no precision", () => {
  for (const source of [
    "CAST(a AS JSON)",
    "CAST(a AS REAL)",
    "CAST(a AS YEAR)",
    "CAST(a AS FLOAT(10))",
    "CAST(a AS float(30))",
  ]) {
    const error = refused(grammar.expression, source);
    assert.equal(error.committed, true, source);
    accepted(mysql.expression, source);
  }
  refused(grammar.castType, "JSON");
  for (const source of [
    "CREATE TABLE t (a INT, CHECK (CAST(a AS YEAR) > 0))",
    "CREATE TABLE t (a INT, b DOUBLE AS (CAST(a AS REAL)))",
    "CREATE VIEW v AS SELECT CAST(a AS JSON) AS j FROM t",
  ]) {
    assert.equal(refused(grammar.schema, source).committed, true, source);
    accepted(mysql.schema, source);
  }
  assert.equal(format(grammar.expression, "cast(a as float)"), "CAST(a AS FLOAT)");
  assert.equal(format(grammar.expression, "CAST(a AS DOUBLE)"), "CAST(a AS DOUBLE)");
  assert.equal(format(grammar.expression, "CAST(a AS DECIMAL(8, 2))"), "CAST(a AS DECIMAL(8, 2))");
});

test("row 4: MariaDB's reserved words are refused as bare names and written quoted", () => {
  for (const word of ["offset", "returning", "vector", "current_role"]) {
    refused(grammar.createTable, `CREATE TABLE t (${word} INT)`);
    accepted(mysql.createTable, `CREATE TABLE t (${word} INT)`);
    const written = encode(grammar.identifier, word);
    assert.ok(Result.isSuccess(written));
    assert.equal(written.success, `\`${word}\``);
  }
  // Words MySQL reserves and MariaDB does not: bare names here, written quoted as keywords.
  for (const word of ["database", "schema", "generated", "stored", "virtual", "row", "function"]) {
    accepted(grammar.createTable, `CREATE TABLE t (${word} INT)`);
    refused(mysql.createTable, `CREATE TABLE t (${word} INT)`);
  }
  assert.equal(
    format(grammar.createTable, "CREATE TABLE t (`offset` INT, `database` INT)"),
    "CREATE TABLE t (\n  `offset` INT,\n  `database` INT\n)",
  );
  assert.equal(grammar.lexicon.reserved.size, reservedKeywords.length);
  assert.equal(grammar.lexicon.keywords.size, reservedKeywords.length + nonReservedKeywords.length);
  assert.ok(Object.isFrozen(grammar.lexicon));
});

test("the subset's other forms parse and format as in MySQL", () => {
  const source = [
    "CREATE DATABASE IF NOT EXISTS app CHARACTER SET utf8mb4 COLLATE utf8mb4_uca1400_ai_ci",
    "CREATE TABLE app.users (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, " +
      "email VARCHAR(255) NOT NULL UNIQUE, score FLOAT CHECK (score >= 0), " +
      "total INT AS (id + 1) STORED UNIQUE, doc LONGTEXT COLLATE utf8mb4_bin, " +
      "created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3), " +
      "CONSTRAINT doc_json CHECK (JSON_VALID(doc)), INDEX by_email (email(10) DESC)) ENGINE = InnoDB",
    "CREATE INDEX by_score ON app.users (score, id)",
    "CREATE VIEW app.v AS SELECT id, CAST(score AS SIGNED) AS s FROM app.users WHERE id > 0 LIMIT 10 OFFSET 2",
  ].join(";\n");
  const statements = accepted(schema, source);
  assert.equal(statements.length, 4);
  const written = encode(schema, statements);
  assert.ok(Result.isSuccess(written));
  assert.deepEqual(accepted(mysql.schema, written.success), statements);
  assert.deepEqual(accepted(schema, written.success), statements);
});

test("the grammar refuses to write what it refuses to read", () => {
  const expression: Expression = { _tag: "NullLiteral" };
  const functional: KeyPart = { expression };
  const index = { _tag: "Index" as const, keyParts: [functional], name: "i" };
  assert.ok(Result.isFailure(encode(grammar.tableElement, index)));
  assert.ok(Result.isSuccess(encode(mysql.tableElement, index)));

  for (const name of ["json"] as const) {
    assert.ok(Result.isFailure(encode(grammar.typeName, { name })));
    assert.ok(Result.isSuccess(encode(mysql.typeName, { name })));
  }
  for (const value of [
    { name: "json" },
    { name: "real" },
    { name: "year" },
    { name: "float", precision: 10 },
  ] as const) {
    assert.ok(Result.isFailure(encode(grammar.castType, value)), value.name);
    assert.ok(Result.isSuccess(encode(mysql.castType, value)), value.name);
  }

  const named: CheckAttribute = { _tag: "Check", constraint: "c", expression };
  assert.ok(Result.isFailure(encode(grammar.columnAttribute, named)));
  const column = (...attributes: ColumnAttribute[]): ColumnDefinition => ({
    _tag: "ColumnDefinition",
    attributes,
    name: "b",
    type: { name: "int" },
  });
  const stored: ColumnAttribute = { _tag: "Generated", expression, storage: "STORED" };
  const check: ColumnAttribute = { _tag: "Check", expression };
  for (const [value, message] of [
    [column(named), namedColumnCheckMessage],
    [column(stored, { _tag: "NotNull" }), `Expected ${generatedColumnMessage}`],
    [column(stored, { _tag: "Null" }), `Expected ${generatedColumnMessage}`],
    [column(stored, { _tag: "PrimaryKey" }), `Expected ${generatedColumnMessage}`],
    [column(check, { _tag: "Unique" }, check), `Expected ${secondColumnCheckMessage}`],
  ] as const) {
    const written = encode(grammar.columnDefinition, value);
    assert.ok(Result.isFailure(written));
    assert.equal(written.failure.message, message);
    assert.ok(Result.isSuccess(encode(mysql.columnDefinition, value)));
  }
  const kept = encode(grammar.columnDefinition, column(stored, { _tag: "Unique" }, check));
  assert.ok(Result.isSuccess(kept));
  assert.equal(kept.success, "b INT GENERATED ALWAYS AS (NULL) STORED UNIQUE CHECK (NULL)");
});

test("MariaDB grammars are independent of each other and of MySQL's grammar", () => {
  const sources = Object.values(rejections).flatMap((cases) => cases);
  const isolation = captureIsolation({
    corpus: () =>
      new Map(
        sources.map(([field, source]) => [
          `${field}: ${source}`,
          format(mysql[field] as Codec<unknown>, source),
        ]),
      ),
    sharedState: () => ({
      keywords: mysqlLexicon.keywords.size,
      reserved: [...mysqlLexicon.reserved].sort(),
    }),
  });
  const second = mariadbGrammar();
  assert.notEqual(second, grammar);
  assertIndependent({ default: grammar, mysql, mysqlPlain: mysqlGrammar(), second }, [
    "schema",
    "createTable",
    "columnDefinition",
    "columnAttribute",
    "columnAttributes",
    "createIndex",
    "createView",
    "expression",
    "typeName",
    "castType",
    "tableElements",
    "statements",
  ]);
  // Interleave the grammars on the same sources.
  for (const [field, source, at] of sources) {
    for (const instance of [second, grammar]) {
      assert.equal(refused(instance[field] as Codec<unknown>, source).offset, source.indexOf(at));
    }
    accepted(mysql[field] as Codec<unknown>, source);
  }
  isolation.assertUnchanged();
});
