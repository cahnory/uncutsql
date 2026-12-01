import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import { grammar as mysql } from "@uncutsql/mysql";
import { mysqlTrivia, skipMysqlTrivia } from "@uncutsql/mysql/tokens";

import { grammar, mariadbGrammar } from "../src/index.ts";
import type { MariadbGrammar } from "../src/index.ts";
import { mariadbCommentMessage, mariadbTrivia } from "../src/lexer/trivia.ts";
import { skipMariadbTrivia, trivia } from "../src/tokens.ts";

const [versionMessage, hintMessage] = mysqlTrivia.rejected.map(({ message }) => message);

const decodeTrivia = (source: string, offset = 0) =>
  Effect.runSync(Effect.result(trivia.decode({ offset, source })));

const decode = <A>(codec: Codec<A>, source: string) =>
  Effect.runSync(Effect.result(document(codec).decode(source)));

const encode = <A>(codec: Codec<A>, value: A): string =>
  Effect.runSync(document(codec).encode(value));

/** Asserts a committed error with `message` at `offset`. */
const assertRejected = (
  result: Result.Result<unknown, unknown>,
  offset: number,
  message: string,
  label: string,
) => {
  assert.ok(Result.isFailure(result), label);
  assert.ok(result.failure instanceof ParseError, label);
  assert.equal(result.failure.committed, true, label);
  assert.equal(result.failure.offset, offset, label);
  assert.deepEqual(result.failure.expected, [message], label);
};

test("the trivia data is MySQL's rejections plus /*M!, frozen", () => {
  assert.deepEqual(mariadbTrivia.rejected, [
    ...mysqlTrivia.rejected,
    { message: mariadbCommentMessage, prefix: "/*M!" },
  ]);
  assert.ok(Object.isFrozen(mariadbTrivia) && Object.isFrozen(mariadbTrivia.rejected));
  assert.match(mariadbCommentMessage, /MariaDB executes their content/);
});

test("/*M! and /*M!NNNNNN are not skipped and are rejected with their message", () => {
  for (const [source, offset] of [
    ["/*M! SELECT 1 */x", 0],
    ["  /*M!120304 x */", 2],
    ["# c\n/*M!*/", 4],
    ["/* a */ /*M! b */", 8],
  ] as const) {
    assert.equal(skipMariadbTrivia(source, 0), offset, source);
    assertRejected(decodeTrivia(source), offset, mariadbCommentMessage, source);
  }
});

test("/*m! and other block comments are plain comments (case-sensitive, as on the server)", () => {
  assert.equal(skipMariadbTrivia("/*m! a */x", 0), 9);
  assert.equal(skipMariadbTrivia("/* M! a */x", 0), 10);
  const result = decodeTrivia("/*m! a */ -- b\n# c\nx");
  assert.ok(Result.isSuccess(result));
  assert.equal(result.success.next.offset, 19);
});

test("MySQL's rejections hold: version comments and optimizer hints", () => {
  assertRejected(decodeTrivia("/*!50700 x */"), 0, versionMessage!, "/*!");
  assertRejected(decodeTrivia(" /*+ hint */"), 1, hintMessage!, "/*+");
  assert.equal(skipMariadbTrivia("/*! x */", 0), 0);
});

test("MySQL's skipper still reads /*M! as a comment", () => {
  assert.equal(skipMysqlTrivia("/*M! a */x", 0), 9);
});

/** Sources where `/*M! … *\/` stands where a token is read, by the grammar field that reads it. */
const cases: readonly (readonly [keyof MariadbGrammar, string])[] = [
  ["schema", "/*M! a */ CREATE DATABASE d"],
  ["schema", "CREATE DATABASE a; /*M! a */ CREATE DATABASE b;"],
  ["schema", "CREATE DATABASE a /*M! a */"],
  ["schema", "CREATE /*M! a */ TABLE t (a INT)"],
  ["createTable", "CREATE TABLE t (a INT /*M! a */ NOT NULL)"],
  ["createTable", "CREATE TABLE t (a INT) ENGINE /*M!100000 a */ = InnoDB"],
  ["createTable", "CREATE TABLE db /*M! a */ .t (a INT)"],
  ["createIndex", "CREATE UNIQUE /*M! a */ INDEX i ON t (a)"],
  ["createDatabase", "CREATE DATABASE d /*M! a */ CHARACTER SET utf8mb4"],
  ["createView", "CREATE VIEW v (a /*M! a */) AS SELECT a FROM t"],
  ["expression", "a + /*M! a */ 1"],
  ["expression", "coalesce(a, /*M! a */ b)"],
  ["expression", "CAST(a AS /*M! a */ SIGNED)"],
  ["typeName", "INT /*M! a */ UNSIGNED"],
  ["createTable", "CREATE TABLE t (a /*M! a */ INT)"],
  ["query", "SELECT a FROM t /*M! a */ WHERE a > 0"],
  ["columnDefinition", "a INT /*M! a */ DEFAULT 1"],
  ["tableElement", "PRIMARY KEY ( /*M! a */ a)"],
];

test("/*M! is rejected everywhere a token is read, by every MariaDB grammar", () => {
  for (const instance of [grammar, mariadbGrammar()]) {
    for (const [field, source] of cases) {
      assertRejected(
        decode(instance[field] as Codec<unknown>, source),
        source.indexOf("/*M!"),
        mariadbCommentMessage,
        source,
      );
    }
  }
});

test("MySQL's grammar still skips /*M!, and /*m! reads and writes as in MySQL", () => {
  for (const [field, source] of cases) {
    const mysqlCodec = mysql[field] as Codec<unknown>;
    const read = decode(mysqlCodec, source);
    assert.ok(Result.isSuccess(read), source);
    const lower = source.replace("/*M!", "/*m!");
    const mariadbRead = decode(grammar[field] as Codec<unknown>, lower);
    assert.ok(Result.isSuccess(mariadbRead), lower);
    assert.deepEqual(mariadbRead.success, read.success, lower);
    assert.equal(
      encode(grammar[field] as Codec<unknown>, mariadbRead.success),
      encode(mysqlCodec, read.success),
      lower,
    );
  }
});
