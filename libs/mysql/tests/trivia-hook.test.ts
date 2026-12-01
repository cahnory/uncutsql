import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import { assertIndependent, captureIsolation } from "@uncutsql/conformance";

import { grammar, mysqlGrammar } from "../src/index.ts";
import type { MysqlTrivia } from "../src/index.ts";
import { mysqlTokens, mysqlTrivia, triviaSkipper } from "../src/tokens.ts";

// A neutral derivation (ADR 0012 Decision 4): its trivia also rejects a made-up `/*X!` opening.

const xMessage = "X comments are not supported";
const withX = (base: MysqlTrivia): MysqlTrivia => ({
  rejected: [...base.rejected, { message: xMessage, prefix: "/*X!" }],
});

const decode = <A>(codec: Codec<A>, source: string) =>
  Effect.runSync(Effect.result(document(codec).decode(source)));

const encode = <A>(codec: Codec<A>, value: A): string =>
  Effect.runSync(document(codec).encode(value));

/** Asserts a committed rejection of `/*X!` at its offset in `source`. */
const assertRejected = <A>(codec: Codec<A>, source: string) => {
  const result = decode(codec, source);
  assert.ok(Result.isFailure(result), source);
  assert.ok(result.failure instanceof ParseError, source);
  assert.equal(result.failure.committed, true, source);
  assert.equal(result.failure.offset, source.indexOf("/*X!"), source);
  assert.deepEqual(result.failure.expected, [xMessage], source);
};

const assertAccepted = <A>(codec: Codec<A>, source: string): A => {
  const result = decode(codec, source);
  assert.ok(Result.isSuccess(result), source);
  return result.success;
};

/** Sources where `/*X! … *\/` stands where a token is read, by the grammar field that reads it. */
const cases: readonly (readonly [keyof ReturnType<typeof mysqlGrammar>, string])[] = [
  // The schema document: before, between and after statements.
  ["schema", "/*X! a */ CREATE DATABASE d"],
  ["schema", "CREATE DATABASE a; /*X! a */ CREATE DATABASE b;"],
  ["schema", "CREATE DATABASE a /*X! a */"],
  // The statement dispatch and between keywords.
  ["schema", "CREATE /*X! a */ TABLE t (a INT)"],
  // (Inside a multi-word phrase such as `IF NOT EXISTS`, a failure is uncommitted by design, as
  // for MySQL's own rejected comments; the text is still rejected, at the phrase.)
  ["createTable", "CREATE TABLE /*X! a */ IF NOT EXISTS t (a INT)"],
  ["createTable", "CREATE TABLE t (a INT /*X! a */ NOT NULL)"],
  ["createTable", "CREATE TABLE t (a INT) ENGINE /*X! a */ = InnoDB"],
  ["createIndex", "CREATE UNIQUE /*X! a */ INDEX i ON t (a)"],
  ["createDatabase", "CREATE DATABASE d /*X! a */ CHARACTER SET utf8mb4"],
  // Names and punctuation.
  ["createTable", "CREATE TABLE db /*X! a */ .t (a INT)"],
  ["createView", "CREATE VIEW v (a /*X! a */) AS SELECT a FROM t"],
  // The expression: its start, operators, operands, calls and CAST.
  ["expression", "/*X! a */ a + 1"],
  ["expression", "a + /*X! a */ 1"],
  ["expression", "a /*X! a */ BETWEEN 1 AND 2"],
  ["expression", "coalesce(a, /*X! a */ b)"],
  ["expression", "CAST(a AS /*X! a */ SIGNED)"],
  ["castType", "DECIMAL( /*X! a */ 8, 2)"],
  // A type name, alone and in a column definition.
  ["typeName", "/*X! a */ INT"],
  ["typeName", "INT /*X! a */ UNSIGNED"],
  ["typeName", "VARCHAR(10) CHARACTER /*X! a */ SET utf8mb4"],
  ["createTable", "CREATE TABLE t (a /*X! a */ INT)"],
  // The query of a view.
  ["query", "SELECT a FROM t /*X! a */ WHERE a > 0"],
  ["query", "SELECT a FROM t ORDER BY a LIMIT /*X! a */ 1"],
];

test("a derived trivia propagates to every place a token is read", () => {
  const derived = mysqlGrammar({ trivia: withX });
  for (const [field, source] of cases) {
    assertRejected(derived[field] as Codec<unknown>, source);
  }
});

test("the default grammar and an underived grammar still skip /*X! as a comment", () => {
  const derived = mysqlGrammar({ trivia: withX });
  for (const instance of [grammar, mysqlGrammar()]) {
    for (const [field, source] of cases) {
      const codec = instance[field] as Codec<unknown>;
      const value = assertAccepted(codec, source);
      // Encoding is shared: both grammars write the same text.
      assert.equal(encode(derived[field] as Codec<unknown>, value), encode(codec, value), source);
    }
  }
});

test("a derived trivia keeps the rejections it inherits and reads plain comments", () => {
  const derived = mysqlGrammar({ trivia: withX });
  const version = decode(derived.schema, "/*!50700 CREATE DATABASE d */");
  assert.ok(Result.isFailure(version));
  assert.deepEqual(version.failure.expected, [mysqlTrivia.rejected[0]!.message]);
  assertAccepted(derived.schema, "# x\nCREATE /* X! */ DATABASE d -- y\n;");
});

test("the trivia hook receives MySQL's frozen rules, and later changes to its result have no effect", () => {
  let received: MysqlTrivia | undefined;
  const rejected = [{ message: xMessage, prefix: "/*X!" }];
  const derived = mysqlGrammar({
    trivia: (base) => {
      received = base;
      return { rejected };
    },
  });
  assert.equal(received, mysqlTrivia);
  assert.ok(Object.isFrozen(mysqlTrivia) && Object.isFrozen(mysqlTrivia.rejected));
  rejected.push({ message: "Y", prefix: "/*Y!" });
  rejected[0] = { message: "changed", prefix: "/*Z!" };
  assertRejected(derived.expression, "a + /*X! a */ 1");
  assertAccepted(derived.expression, "a + /*Y! a */ 1");
  // The replacement drops MySQL's rejections: a version comment is a plain comment there.
  assertAccepted(derived.expression, "a + /*! a */ 1");
});

test("an empty rejected prefix is a TypeError when the grammar is built", () => {
  assert.throws(
    () => mysqlGrammar({ trivia: () => ({ rejected: [{ message: "m", prefix: "" }] }) }),
    TypeError,
  );
});

test("tokens and skippers built from a trivia record read its rules", () => {
  const rules = withX(mysqlTrivia);
  const skip = triviaSkipper(rules);
  assert.equal(skip("  /* a */ x", 0), 10);
  assert.equal(skip("  /*X! a */ x", 0), 2);
  const tokens = mysqlTokens(rules);
  const result = decode(tokens.keyword("SELECT"), "/*X! */ SELECT");
  assert.ok(Result.isFailure(result));
  assert.deepEqual(result.failure.expected, [xMessage]);
});

test("a derived grammar is independent of the default grammar and leaves shared state untouched", () => {
  const isolation = captureIsolation({
    corpus: () =>
      new Map(
        cases.map(([field, source]) => {
          const codec = grammar[field] as Codec<unknown>;
          return [`${field}: ${source}`, encode(codec, assertAccepted(codec, source))] as const;
        }),
      ),
    sharedState: () => ({
      rejected: mysqlTrivia.rejected.map(({ message, prefix }) => [prefix, message]),
    }),
  });
  const derived = mysqlGrammar({ trivia: withX });
  const plain = mysqlGrammar();
  assertIndependent({ default: grammar, derived, plain }, [
    "schema",
    "createTable",
    "createDatabase",
    "createIndex",
    "createView",
    "expression",
    "query",
    "typeName",
    "castType",
    "columnAttributes",
    "tableElements",
    "tableOptions",
    "statements",
  ]);
  // Interleave the derived and default grammars on the same sources.
  for (const [field, source] of cases) {
    assertRejected(derived[field] as Codec<unknown>, source);
    assertAccepted(grammar[field] as Codec<unknown>, source);
    assertAccepted(plain[field] as Codec<unknown>, source);
  }
  isolation.assertUnchanged();
});
