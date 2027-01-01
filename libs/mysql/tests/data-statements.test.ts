import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { ParseError } from "@uncutsql/codec";

import { dialect, grammar, schema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const statementDocument = document(grammar.statement, trivia);
const schemaDocument = document(schema, trivia);

/** Each spelling reads as one value, printed canonically, which reads back unchanged. */
const prints = (cases: readonly (readonly [string, string, string])[]) => {
  for (const [first, second, printed] of cases) {
    const value = run(statementDocument.decode(first));
    assert.deepEqual(run(statementDocument.decode(second)), value, second);
    assert.equal(run(statementDocument.encode(value)), printed, first);
    assert.deepEqual(run(statementDocument.decode(printed)), value, printed);
    assert.deepEqual(run(dialect.parse(first)), [value], first);
  }
};

test("UPDATE prints canonically, with AS, qualified targets and WHERE", () => {
  prints([
    ["UPDATE t SET a = 1", "update `t` set `a`=1", "UPDATE t SET a = 1"],
    [
      "UPDATE db.t AS x SET x.a = x.b + 1, b = 'y' WHERE x.a IS NULL",
      "Update `db`.`t` As `x` SET `x`.`a` = `x`.`b` + 1 , b='y' where ( x.a IS NULL )",
      "UPDATE db.t AS x SET x.a = x.b + 1, b = 'y' WHERE x.a IS NULL",
    ],
    ["UPDATE t SET db.t.a = 2", "UPDATE t SET `db`.`t`.`a` = (2)", "UPDATE t SET db.t.a = 2"],
  ]);
});

test("DELETE FROM prints canonically, with and without WHERE", () => {
  prints([
    ["DELETE FROM t", "delete from `t`", "DELETE FROM t"],
    [
      "DELETE FROM db.t WHERE a = 1 AND b < 2",
      "delete FROM `db`.t where (a=1) and (b<2)",
      "DELETE FROM db.t WHERE a = 1 AND b < 2",
    ],
  ]);
});

test("INSERT INTO prints canonically, one or more rows of expressions", () => {
  prints([
    ["INSERT INTO t VALUES (1)", "insert into `t` values(1)", "INSERT INTO t VALUES (1)"],
    [
      "INSERT INTO db.t (b, a) VALUES (NULL, -1), ('x', CURRENT_TIMESTAMP)",
      "INSERT INTO `db`.`t`(`b`,`a`) VALUES (null,-1) , ('x', current_timestamp())",
      "INSERT INTO db.t (b, a) VALUES (NULL, -1), ('x', CURRENT_TIMESTAMP)",
    ],
  ]);
});

test("TRUNCATE reads both spellings and writes TRUNCATE TABLE", () => {
  prints([
    ["TRUNCATE t", "truncate table `t`", "TRUNCATE TABLE t"],
    ["TRUNCATE TABLE db.`order`", "TRUNCATE db.`order`", "TRUNCATE TABLE db.`order`"],
  ]);
});

test("every other form of the data statements is a committed refusal naming it", () => {
  for (const [source, what] of [
    ["UPDATE IGNORE t SET a = 1", "UPDATE IGNORE"],
    ["UPDATE LOW_PRIORITY t SET a = 1", "UPDATE LOW_PRIORITY"],
    ["UPDATE t, u SET a = 1", "UPDATE with several tables"],
    ["UPDATE t JOIN u ON 1 SET a = 1", "UPDATE with several tables"],
    ["UPDATE t AS x LEFT JOIN u ON 1 SET a = 1", "UPDATE with several tables"],
    ["UPDATE t x SET a = 1", "UPDATE with an alias without AS"],
    ["UPDATE t PARTITION (p0) SET a = 1", "UPDATE with PARTITION"],
    ["UPDATE t SET a = DEFAULT", "UPDATE with DEFAULT as a value"],
    ["UPDATE t SET a = 1 ORDER BY a", "UPDATE with ORDER BY"],
    ["UPDATE t SET a = 1 WHERE a = 1 LIMIT 1", "UPDATE with LIMIT"],
    ["UPDATE t SET a = 1 RETURNING a", "UPDATE with RETURNING"],
    ["UPDATE t SET a = 1 b", "UPDATE with a trailing form"],
    ["DELETE IGNORE FROM t", "DELETE IGNORE"],
    ["DELETE LOW_PRIORITY FROM t", "DELETE LOW_PRIORITY"],
    ["DELETE QUICK FROM t", "DELETE QUICK"],
    ["DELETE t FROM t", "DELETE with an alias, several tables or no FROM"],
    ["DELETE FROM t, u", "DELETE with several tables"],
    ["DELETE FROM t AS x", "DELETE with an alias"],
    ["DELETE FROM t PARTITION (p0)", "DELETE with PARTITION"],
    ["DELETE FROM t USING t", "DELETE with USING"],
    ["DELETE FROM t ORDER BY a", "DELETE with ORDER BY"],
    ["DELETE FROM t WHERE a = 1 LIMIT 1", "DELETE with LIMIT"],
    ["DELETE FROM t RETURNING a", "DELETE with RETURNING"],
    ["DELETE FROM t x", "DELETE with a trailing form"],
    ["INSERT DELAYED INTO t VALUES (1)", "INSERT DELAYED"],
    ["INSERT HIGH_PRIORITY INTO t VALUES (1)", "INSERT HIGH_PRIORITY"],
    ["INSERT IGNORE INTO t VALUES (1)", "INSERT IGNORE"],
    ["INSERT LOW_PRIORITY INTO t VALUES (1)", "INSERT LOW_PRIORITY"],
    ["INSERT t VALUES (1)", "INSERT without INTO"],
    ["INSERT INTO t PARTITION (p0) VALUES (1)", "INSERT with PARTITION"],
    ["INSERT INTO t AS x VALUES (1)", "INSERT with an alias"],
    ["INSERT INTO t SELECT 1", "INSERT with a SELECT source"],
    ["INSERT INTO t (a) SELECT 1", "INSERT with a SELECT source"],
    ["INSERT INTO t (SELECT 1)", "INSERT with a SELECT source"],
    ["INSERT INTO t SET a = 1", "INSERT with SET"],
    ["INSERT INTO t TABLE u", "INSERT with a TABLE source"],
    ["INSERT INTO t WITH c AS (SELECT 1) SELECT * FROM c", "INSERT with a WITH source"],
    ["INSERT INTO t VALUE (1)", "INSERT with singular VALUE"],
    ["INSERT INTO t (a)", "INSERT without VALUES"],
    ["INSERT INTO t VALUES ROW(1)", "INSERT with ROW"],
    ["INSERT INTO t VALUES (1), ROW(2)", "INSERT with ROW"],
    ["INSERT INTO t VALUES ()", "INSERT with an empty VALUES row"],
    ["INSERT INTO t VALUES (DEFAULT)", "INSERT with DEFAULT as a value"],
    ["INSERT INTO t VALUES (1) AS new", "INSERT with a row alias"],
    [
      "INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = 1",
      "INSERT with ON DUPLICATE KEY UPDATE",
    ],
    ["INSERT INTO t VALUES (1) RETURNING a", "INSERT with RETURNING"],
    ["INSERT INTO t VALUES (1) x", "INSERT with a trailing form"],
    ["TRUNCATE t, u", "TRUNCATE with several tables"],
    ["TRUNCATE t CASCADE", "TRUNCATE with a trailing form"],
    ["REPLACE INTO t VALUES (1)", "The REPLACE INTO statement"],
    ["WITH c AS (SELECT 1) DELETE FROM t", "The WITH C statement"],
  ] as const) {
    for (const codec of [statementDocument, schemaDocument]) {
      const result = run(Effect.result(codec.decode(source) as Effect.Effect<unknown, ParseError>));
      assert.ok(Result.isFailure(result), `${source} is accepted`);
      const error = result.failure as ParseError;
      assert.ok(error.committed, source);
      assert.match(error.message, new RegExp(`^${what} at 1:\\d+ is not supported yet$`), source);
    }
  }
});

test("a mixed document round-trips in source order", () => {
  const source = [
    "CREATE TABLE t (\n  a INT\n);",
    "INSERT INTO t VALUES (1);",
    "UPDATE t SET a = 2;",
    "DELETE FROM t;",
    "TRUNCATE TABLE t;",
  ].join("\n");
  const value = run(schemaDocument.decode(source));
  assert.deepEqual(
    value.map((item) => item._tag),
    ["CreateTable", "Insert", "Update", "Delete", "Truncate"],
  );
  assert.equal(run(schemaDocument.encode(value)), source);
});
