import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { ParseError } from "@uncutsql/codec";
import { SchemaDiffError } from "@uncutsql/core";

import { dataSchema, dataStatement, replayData } from "../src/data-replay.ts";
import { grammar, schema, toDatabaseSchema } from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const internal = document(dataSchema, trivia);
const internalStatement = document(dataStatement, trivia);
const publicDocument = document(schema, trivia);

/** The parse error of a document the internal codec refuses. */
const failure = (source: string): ParseError => {
  const result = run(Effect.result(internal.decode(source)));
  assert.ok(Result.isFailure(result), `${source} is accepted`);
  return result.failure as ParseError;
};

test("TRUNCATE reads both spellings and writes the canonical TRUNCATE TABLE form", () => {
  for (const [source, table, printed] of [
    ["TRUNCATE t", { name: "t" }, "TRUNCATE TABLE t"],
    ["TRUNCATE TABLE t", { name: "t" }, "TRUNCATE TABLE t"],
    ["truncate table t", { name: "t" }, "TRUNCATE TABLE t"],
    ["TRUNCATE TABLE T", { name: "T" }, "TRUNCATE TABLE T"],
    ["TRUNCATE `t`", { name: "t" }, "TRUNCATE TABLE t"],
    ["TRUNCATE TABLE db.t", { database: "db", name: "t" }, "TRUNCATE TABLE db.t"],
    ["TRUNCATE TABLE `db`.`t`", { database: "db", name: "t" }, "TRUNCATE TABLE db.t"],
    ["TRUNCATE TABLE `order`", { name: "order" }, "TRUNCATE TABLE `order`"],
  ] as const) {
    const value = run(internalStatement.decode(source));
    assert.deepEqual(value, { _tag: "Truncate", table }, source);
    assert.equal(run(internalStatement.encode(value)), printed, source);
    assert.deepEqual(run(internalStatement.decode(printed)), value, printed);
  }
});

test("DELETE FROM reads the single-table form and writes the canonical DELETE FROM form", () => {
  for (const [source, table, printed] of [
    ["DELETE FROM t", { name: "t" }, "DELETE FROM t"],
    ["delete from t", { name: "t" }, "DELETE FROM t"],
    ["DELETE FROM T", { name: "T" }, "DELETE FROM T"],
    ["DELETE FROM `t`", { name: "t" }, "DELETE FROM t"],
    ["DELETE FROM db.t", { database: "db", name: "t" }, "DELETE FROM db.t"],
    ["DELETE FROM `db`.`t`", { database: "db", name: "t" }, "DELETE FROM db.t"],
    ["DELETE FROM `order`", { name: "order" }, "DELETE FROM `order`"],
  ] as const) {
    const value = run(internalStatement.decode(source));
    assert.deepEqual(value, { _tag: "Delete", table }, source);
    assert.equal(run(internalStatement.encode(value)), printed, source);
    assert.deepEqual(run(internalStatement.decode(printed)), value, printed);
  }
});

test("INSERT INTO reads the single-row literal form and writes the canonical form", () => {
  for (const [source, expected, printed] of [
    [
      "INSERT INTO t VALUES (1)",
      { _tag: "Insert", table: { name: "t" }, values: [{ _tag: "Integer", text: "1" }] },
      "INSERT INTO t VALUES (1)",
    ],
    [
      "insert into t values (1)",
      { _tag: "Insert", table: { name: "t" }, values: [{ _tag: "Integer", text: "1" }] },
      "INSERT INTO t VALUES (1)",
    ],
    [
      "INSERT INTO t (id) VALUES (1)",
      {
        _tag: "Insert",
        columns: ["id"],
        table: { name: "t" },
        values: [{ _tag: "Integer", text: "1" }],
      },
      "INSERT INTO t (id) VALUES (1)",
    ],
    // The written order of the list and of the values is preserved, not the model order.
    [
      "INSERT INTO t (b, a) VALUES (2, 1)",
      {
        _tag: "Insert",
        columns: ["b", "a"],
        table: { name: "t" },
        values: [
          { _tag: "Integer", text: "2" },
          { _tag: "Integer", text: "1" },
        ],
      },
      "INSERT INTO t (b, a) VALUES (2, 1)",
    ],
    [
      "INSERT INTO `db`.`t` (`a`) VALUES (-1)",
      {
        _tag: "Insert",
        columns: ["a"],
        table: { database: "db", name: "t" },
        values: [{ _tag: "Integer", text: "-1" }],
      },
      "INSERT INTO db.t (a) VALUES (-1)",
    ],
    [
      "INSERT INTO t (a) VALUES (NULL)",
      { _tag: "Insert", columns: ["a"], table: { name: "t" }, values: [{ _tag: "Null" }] },
      "INSERT INTO t (a) VALUES (NULL)",
    ],
    [
      "INSERT INTO t VALUES (0, -12, NULL)",
      {
        _tag: "Insert",
        table: { name: "t" },
        values: [
          { _tag: "Integer", text: "0" },
          { _tag: "Integer", text: "-12" },
          { _tag: "Null" },
        ],
      },
      "INSERT INTO t VALUES (0, -12, NULL)",
    ],
  ] as const) {
    const value = run(internalStatement.decode(source));
    assert.deepEqual(value, expected, source);
    assert.equal(run(internalStatement.encode(value)), printed, source);
    assert.deepEqual(run(internalStatement.decode(printed)), value, printed);
  }
});

test("every unsupported INSERT form is a committed refusal, directly and in a document", () => {
  for (const [source, what] of [
    ["INSERT t VALUES (1)", "INSERT without INTO"],
    ["INSERT INTO t VALUE (1)", "INSERT with singular VALUE"],
    ["INSERT INTO t VALUES ROW(1)", "INSERT with ROW"],
    ["INSERT INTO t VALUES (1), (2)", "INSERT with several rows"],
    ["INSERT INTO t VALUES ()", "INSERT with an empty VALUES row"],
    ["INSERT DELAYED INTO t VALUES (1)", "INSERT DELAYED"],
    ["INSERT HIGH_PRIORITY INTO t VALUES (1)", "INSERT HIGH_PRIORITY"],
    ["INSERT IGNORE INTO t VALUES (1)", "INSERT IGNORE"],
    ["INSERT LOW_PRIORITY INTO t VALUES (1)", "INSERT LOW_PRIORITY"],
    ["INSERT INTO t AS x VALUES (1)", "INSERT with an alias"],
    ["INSERT INTO t PARTITION (p0) VALUES (1)", "INSERT with PARTITION"],
    ["INSERT INTO t SET a = 1", "INSERT with SET"],
    ["INSERT INTO t SELECT 1", "INSERT with a SELECT source"],
    ["INSERT INTO t TABLE u", "INSERT with a TABLE source"],
    ["INSERT INTO t WITH c AS (SELECT 1) SELECT * FROM c", "INSERT with a WITH source"],
    [
      "INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE id = 2",
      "INSERT with ON DUPLICATE KEY UPDATE",
    ],
    ["INSERT INTO t VALUES (1) RETURNING id", "INSERT with RETURNING"],
    ["INSERT INTO t VALUES (1) extra", "INSERT with a trailing form"],
    // Non-word trailing forms: the direct codec refuses them committedly too, not only the
    // document loop's separator check.
    ["INSERT INTO t VALUES (1) `extra`", "INSERT with a trailing form"],
    ["INSERT INTO t VALUES (1) (extra)", "INSERT with a trailing form"],
    ["INSERT INTO t VALUES (1) + 2", "INSERT with a trailing form"],
    ["INSERT INTO t VALUES (+1)", "INSERT with an unsupported value"],
    ["INSERT INTO t VALUES (-0)", "INSERT with an unsupported value"],
    ["INSERT INTO t VALUES (01)", "INSERT with an unsupported value"],
    ["INSERT INTO t VALUES (1.5)", "INSERT with an unsupported value"],
    ["INSERT INTO t VALUES (1e3)", "INSERT with an unsupported value"],
    ["INSERT INTO t VALUES ('a')", "INSERT with an unsupported value"],
    ["INSERT INTO t VALUES (TRUE)", "INSERT with an unsupported value"],
    ["INSERT INTO t VALUES (DEFAULT)", "INSERT with an unsupported value"],
    ["INSERT INTO t VALUES (t.id)", "INSERT with an unsupported value"],
    ["INSERT INTO t VALUES (ABS(1))", "INSERT with an unsupported value"],
    ["INSERT INTO t VALUES (- 1)", "INSERT with an unsupported value"],
    ["INSERT INTO t", "INSERT without VALUES"],
    ["INSERT INTO t (id)", "INSERT without VALUES"],
  ] as const) {
    // The direct codec refuses committedly too, not only the document loop.
    const direct = run(Effect.result(dataStatement.decode({ offset: 0, source })));
    assert.ok(Result.isFailure(direct), `${source} is accepted by the direct codec`);
    assert.equal(direct.failure.committed, true, source);
    assert.ok(direct.failure.message.includes(what), `${source}: ${direct.failure.message}`);
    const error = failure(source);
    assert.equal(error.committed, true, source);
    assert.ok(error.message.includes(what), `${source}: ${error.message}`);
    assert.match(error.message, /is not supported yet$/, source);
    // Never the public grammar's wording: once INSERT matches there is no fallback.
    assert.ok(!error.message.includes("The INSERT"), `${source}: ${error.message}`);
  }
  // A missing verb, target, row parenthesis or cell is committed too, and never falls back.
  for (const source of [
    "INSERT",
    "INSERT INTO",
    "INSERT INTO t VALUES 1",
    "INSERT INTO t VALUES (1",
    "INSERT INTO t VALUES (1,)",
  ]) {
    const error = failure(source);
    assert.equal(error.committed, true, source);
    assert.ok(!error.message.includes("The INSERT"), `${source}: ${error.message}`);
  }
  // The terminator and trailing trivia still decode — the trailing guard rejects only real
  // trailing forms, and the document loop keeps its own separator for multi-statement documents.
  for (const source of [
    "INSERT INTO t VALUES (1);",
    "INSERT INTO t VALUES (1) ; ",
    "INSERT INTO t VALUES (1) -- a trailing comment",
  ]) {
    const direct = run(Effect.result(dataStatement.decode({ offset: 0, source })));
    assert.ok(
      Result.isSuccess(direct),
      `${source}: ${Result.isFailure(direct) ? direct.failure.message : ""}`,
    );
  }
  const multi = run(internal.decode("INSERT INTO t VALUES (1); INSERT INTO t VALUES (2)"));
  assert.deepEqual(
    multi.map((item) => item._tag),
    ["Insert", "Insert"],
  );
});

test("the direct INSERT encoder refuses empty rows and noncanonical cells", () => {
  // The encoder refuses what the decoder never reads, so a hand-built statement cannot print an
  // empty row or a noncanonical integer; production replay revalidates both before encoding.
  for (const [handBuilt, expected] of [
    [{ _tag: "Insert", table: { name: "t" }, values: [] }, "Expected at least one value"],
    [
      { _tag: "Insert", table: { name: "t" }, values: [{ _tag: "Integer", text: "01" }] },
      'INSERT with an unsupported value "01"',
    ],
    [
      { _tag: "Insert", table: { name: "t" }, values: [{ _tag: "Integer", text: "+1" }] },
      'INSERT with an unsupported value "+1"',
    ],
    [
      { _tag: "Insert", table: { name: "t" }, values: [{ _tag: "Integer", text: "-0" }] },
      'INSERT with an unsupported value "-0"',
    ],
    [
      { _tag: "Insert", table: { name: "t" }, values: [{ _tag: "Integer", text: "" }] },
      'INSERT with an unsupported value ""',
    ],
    [
      { _tag: "Insert", table: { name: "t" }, values: [{ _tag: "Integer", text: "1.5" }] },
      'INSERT with an unsupported value "1.5"',
    ],
  ] as const) {
    const encoded = run(Effect.result(internalStatement.encode(handBuilt)));
    assert.ok(Result.isFailure(encoded), JSON.stringify(handBuilt));
    assert.equal(encoded.failure.message, expected, JSON.stringify(handBuilt));
  }
  // Control: canonical cells still encode and reparse.
  const value = {
    _tag: "Insert",
    table: { name: "t" },
    values: [{ _tag: "Integer", text: "1" }, { _tag: "Integer", text: "-12" }, { _tag: "Null" }],
  } as const;
  assert.equal(run(internalStatement.encode(value)), "INSERT INTO t VALUES (1, -12, NULL)");
  assert.deepEqual(run(internalStatement.decode("INSERT INTO t VALUES (1, -12, NULL)")), value);
});

test("every filtered, aliased, modified and multi-table DELETE form is a committed refusal", () => {
  for (const [source, what] of [
    ["DELETE FROM t, u", "DELETE with several tables"],
    ["DELETE FROM t WHERE id = 1", "DELETE with a trailing form"],
    ["DELETE FROM t ORDER BY id", "DELETE with a trailing form"],
    ["DELETE FROM t LIMIT 1", "DELETE with a trailing form"],
    ["DELETE FROM t USING u", "DELETE with a trailing form"],
    ["DELETE FROM t PARTITION (p0)", "DELETE with a trailing form"],
    ["DELETE FROM t extra", "DELETE with a trailing form"],
    // The AS alias after the target is refused as a trailing form, committedly.
    ["DELETE FROM t AS x", "DELETE with a trailing form"],
    ["DELETE IGNORE FROM t", "DELETE IGNORE"],
    ["DELETE LOW_PRIORITY FROM t", "DELETE LOW_PRIORITY"],
    ["DELETE QUICK FROM t", "DELETE QUICK"],
    ["DELETE t FROM t", "DELETE with an alias, several tables or no FROM"],
    ["DELETE t1, t2 FROM t1", "DELETE with an alias, several tables or no FROM"],
  ] as const) {
    const error = failure(source);
    assert.equal(error.committed, true, source);
    assert.ok(error.message.includes(what), `${source}: ${error.message}`);
    assert.match(error.message, /is not supported yet$/, source);
    // Never the public grammar's wording: once DELETE matches there is no fallback.
    assert.ok(!error.message.includes("The DELETE"), `${source}: ${error.message}`);
  }
  // The critical case: a filtered delete never parses as a prefix emitting a Total flow.
  assert.equal(failure("DELETE FROM t WHERE id = 1").committed, true);
  // Missing FROM or name is committed too, and never falls back to the public grammar.
  for (const source of ["DELETE", "DELETE FROM", "DELETE FROM ;"]) {
    const error = failure(source);
    assert.equal(error.committed, true, source);
    assert.ok(!error.message.includes("The DELETE"), `${source}: ${error.message}`);
  }
  // Any other trailing token is refused committedly by the document loop's separator check.
  assert.equal(failure("DELETE FROM t `x`").committed, true);
});

test("multi-target, trailing and nameless TRUNCATE forms are committed refusals", () => {
  for (const [source, what] of [
    ["TRUNCATE TABLE t, u", "TRUNCATE with several tables"],
    ["TRUNCATE t, u", "TRUNCATE with several tables"],
    ["TRUNCATE TABLE t extra", "TRUNCATE with a trailing form"],
    ["TRUNCATE TABLE t RESTART IDENTITY", "TRUNCATE with a trailing form"],
  ] as const) {
    const error = failure(source);
    assert.equal(error.committed, true, source);
    assert.ok(error.message.includes(what), `${source}: ${error.message}`);
    assert.match(error.message, /is not supported yet$/, source);
  }
  // Once the verb matched, a missing name is committed too and never falls back to the public
  // grammar, which would name the whole TRUNCATE statement instead.
  for (const source of ["TRUNCATE", "TRUNCATE TABLE", "TRUNCATE TABLE ;"]) {
    const error = failure(source);
    assert.equal(error.committed, true, source);
    assert.ok(!error.message.includes("The TRUNCATE"), `${source}: ${error.message}`);
  }
  // Any other trailing token is refused committedly by the document loop's separator check.
  const other = failure("TRUNCATE TABLE t `x`");
  assert.equal(other.committed, true);
});

test("a mixed document round-trips and prints every TRUNCATE canonically", () => {
  const source = "CREATE TABLE t (id INT); TRUNCATE t; TRUNCATE TABLE `t`;";
  const value = run(internal.decode(source));
  assert.deepEqual(
    value.map((item) => item._tag),
    ["CreateTable", "Truncate", "Truncate"],
  );
  assert.deepEqual(value[1], { _tag: "Truncate", table: { name: "t" } });
  assert.deepEqual(value[2], { _tag: "Truncate", table: { name: "t" } });
  const printed = run(internal.encode(value));
  assert.equal(printed.match(/TRUNCATE TABLE t;/g)?.length, 2, printed);
  assert.deepEqual(run(internal.decode(printed)), value);
});

test("a mixed TRUNCATE and DELETE document round-trips in source order", () => {
  const source = "CREATE TABLE t (id INT); DELETE FROM t; TRUNCATE TABLE t; DELETE FROM `t`;";
  const value = run(internal.decode(source));
  assert.deepEqual(
    value.map((item) => item._tag),
    ["CreateTable", "Delete", "Truncate", "Delete"],
  );
  assert.deepEqual(value[1], { _tag: "Delete", table: { name: "t" } });
  assert.deepEqual(value[2], { _tag: "Truncate", table: { name: "t" } });
  assert.deepEqual(value[3], { _tag: "Delete", table: { name: "t" } });
  const printed = run(internal.encode(value));
  assert.equal(printed.match(/DELETE FROM t;/g)?.length, 2, printed);
  assert.equal(printed.match(/TRUNCATE TABLE t;/g)?.length, 1, printed);
  assert.deepEqual(run(internal.decode(printed)), value);
});

test("a mixed TRUNCATE, DELETE and INSERT document round-trips in source order", () => {
  const source =
    "CREATE TABLE t (id INT); INSERT INTO t (id) VALUES (1); DELETE FROM t; TRUNCATE TABLE t; INSERT INTO t VALUES (2);";
  const value = run(internal.decode(source));
  assert.deepEqual(
    value.map((item) => item._tag),
    ["CreateTable", "Insert", "Delete", "Truncate", "Insert"],
  );
  assert.deepEqual(value[1], {
    _tag: "Insert",
    columns: ["id"],
    table: { name: "t" },
    values: [{ _tag: "Integer", text: "1" }],
  });
  assert.deepEqual(value[4], {
    _tag: "Insert",
    table: { name: "t" },
    values: [{ _tag: "Integer", text: "2" }],
  });
  const printed = run(internal.encode(value));
  assert.equal(printed.match(/INSERT INTO t \(id\) VALUES \(1\);/g)?.length, 1, printed);
  assert.equal(printed.match(/INSERT INTO t VALUES \(2\);/g)?.length, 1, printed);
  assert.equal(printed.match(/DELETE FROM t;/g)?.length, 1, printed);
  assert.equal(printed.match(/TRUNCATE TABLE t;/g)?.length, 1, printed);
  assert.deepEqual(run(internal.decode(printed)), value);
});

test("a DDL-only document parses, prints and models exactly as the public grammar does", () => {
  const source = [
    "-- a leading comment, read by both codecs",
    "CREATE DATABASE d",
    "CREATE TABLE d.t (id INT PRIMARY KEY, a VARCHAR(3))",
    "CREATE INDEX i ON d.t (a)",
    "ALTER TABLE d.t ADD COLUMN b INT NULL",
    "CREATE VIEW d.v AS SELECT id FROM d.t",
    "RENAME TABLE d.t TO d.u",
    "DROP VIEW d.v",
    "DROP TABLE d.u",
    "DROP DATABASE d",
  ].join(";\n");
  const left = run(internal.decodeWithSourceMap(source));
  const right = run(publicDocument.decodeWithSourceMap(source));
  assert.deepEqual(left.value, right.value, "AST");
  assert.deepEqual(left.sourceMap, right.sourceMap, "source nodes");
  assert.equal(
    run(internal.encode(left.value)),
    run(publicDocument.encode(right.value)),
    "canonical bytes",
  );
  // The document is DDL-only, so every value is a public Statement.
  const leftModel = run(toDatabaseSchema(left.value as readonly Statement[]));
  const rightModel = run(toDatabaseSchema(right.value));
  assert.deepEqual(
    JSON.parse(JSON.stringify(leftModel)),
    JSON.parse(JSON.stringify(rightModel)),
    "model JSON",
  );
});

test("a failing DDL document fails identically through the internal fallback", () => {
  const source = "CREATE TABLE t (id INT);\nALTER TABLE t ADD COLUMN;";
  const left = run(Effect.result(internal.decode(source)));
  const right = run(Effect.result(publicDocument.decode(source)));
  assert.ok(Result.isFailure(left) && Result.isFailure(right), "both refuse the document");
  const [leftError, rightError] = [left.failure as ParseError, right.failure as ParseError];
  assert.equal(leftError.committed, rightError.committed);
  assert.equal(leftError.offset, rightError.offset);
  assert.deepEqual(leftError.expected, rightError.expected);
  assert.equal(leftError.message, rightError.message);
});

test("an INSERT into a table with a table or column CHECK is not modelled yet", () => {
  for (const table of [
    "CREATE TABLE t (a INT, CONSTRAINT c CHECK (a > 0))",
    "CREATE TABLE t (a INT CHECK (a > 0))",
  ]) {
    const result = run(Effect.result(replayData([`${table}; INSERT INTO t (a) VALUES (1)`])));
    assert.ok(Result.isFailure(result), table);
    assert.ok(result.failure instanceof SchemaDiffError, table);
    assert.deepEqual(
      result.failure.diagnostics.map(({ code, message, statement }) => [code, message, statement]),
      [["NotModelledYet", "INSERT INTO t: tables with Check constraints are not supported yet", 1]],
      table,
    );
  }
});

test("the public grammar still rejects the data statements and its record is unchanged", () => {
  // Per-tag exact diagnostics: the previous TRUNCATE-specific pins, restored as exact strings,
  // with equivalent exact DELETE pins.
  for (const [source, expected] of [
    ["TRUNCATE t", "The TRUNCATE T statement at 1:1 is not supported yet"],
    ["TRUNCATE TABLE t", "The TRUNCATE TABLE statement at 1:1 is not supported yet"],
    ["TRUNCATE TABLE db.t", "The TRUNCATE TABLE statement at 1:1 is not supported yet"],
    ["DELETE FROM t", "The DELETE FROM statement at 1:1 is not supported yet"],
    ["DELETE FROM db.t", "The DELETE FROM statement at 1:1 is not supported yet"],
    ["INSERT INTO t VALUES (1)", "The INSERT INTO statement at 1:1 is not supported yet"],
    ["INSERT INTO t (id) VALUES (1)", "The INSERT INTO statement at 1:1 is not supported yet"],
  ] as const) {
    const result = run(Effect.result(publicDocument.decode(source)));
    assert.ok(Result.isFailure(result), `${source} is accepted by the public grammar`);
    const error = result.failure as ParseError;
    assert.equal(error.committed, true, source);
    assert.equal(error.message, expected, source);
  }
  // The public statement encoder has no data statement writer either, pinned per tag.
  for (const [handBuilt, expected] of [
    [{ _tag: "Truncate", table: { name: "t" } }, "No statement member writes Truncate"],
    [{ _tag: "Delete", table: { name: "t" } }, "No statement member writes Delete"],
    [
      { _tag: "Insert", table: { name: "t" }, values: [{ _tag: "Integer", text: "1" }] },
      "No statement member writes Insert",
    ],
  ] as const) {
    const encoded = run(Effect.result(grammar.statement.encode(handBuilt as unknown as Statement)));
    assert.ok(Result.isFailure(encoded));
    assert.equal(encoded.failure.message, expected);
  }
  assert.deepEqual(Object.keys(grammar).sort(), [
    "alterDatabase",
    "alterTable",
    "alterTableAction",
    "castType",
    "columnAttribute",
    "columnAttributes",
    "columnDefinition",
    "createDatabase",
    "createIndex",
    "createTable",
    "createView",
    "declareExternalTable",
    "dropDatabase",
    "dropTable",
    "dropView",
    "expression",
    "identifier",
    "lexicon",
    "query",
    "renameTable",
    "schema",
    "statement",
    "statements",
    "tableElement",
    "tableElements",
    "tableOption",
    "tableOptions",
    "typeName",
  ]);
});
