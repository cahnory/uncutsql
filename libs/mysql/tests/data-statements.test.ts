import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { ParseError } from "@uncutsql/codec";

import { dataSchema, dataStatement } from "../src/data-replay.ts";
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

test("the public grammar still rejects the data statements and its record is unchanged", () => {
  // Per-tag exact diagnostics: the previous TRUNCATE-specific pins, restored as exact strings,
  // with equivalent exact DELETE pins.
  for (const [source, expected] of [
    ["TRUNCATE t", "The TRUNCATE T statement at 1:1 is not supported yet"],
    ["TRUNCATE TABLE t", "The TRUNCATE TABLE statement at 1:1 is not supported yet"],
    ["TRUNCATE TABLE db.t", "The TRUNCATE TABLE statement at 1:1 is not supported yet"],
    ["DELETE FROM t", "The DELETE FROM statement at 1:1 is not supported yet"],
    ["DELETE FROM db.t", "The DELETE FROM statement at 1:1 is not supported yet"],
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
