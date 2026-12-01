import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, EncodeError, ParseError } from "@uncutsql/codec";
import { createTable as sqliteCreateTable, schema as sqliteSchema } from "@uncutsql/sqlite";
import type { CreateTable } from "@uncutsql/sqlite";
import { trivia } from "@uncutsql/sqlite/tokens";

import { digitSeparatorMessage, raiseMessageMessage } from "../src/grammar.ts";
import { createTable, expression, grammar, libsqlGrammar, schema } from "../src/index.ts";
import type { LibsqlTableOption } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const failure = <A, E>(effect: Effect.Effect<A, E>): E => {
  const result = Effect.runSync(Effect.result(effect));
  assert.ok(Result.isFailure(result));
  return result.failure;
};

const sqlExpression = document(expression, trivia);

/** Decodes, checks the formatted text, and that it reads back to the same table. */
const roundTrip = (source: string, formatted: string): CreateTable<never, LibsqlTableOption> => {
  const value = run(createTable.decode(source));
  assert.equal(run(createTable.encode(value)), formatted);
  assert.deepEqual(run(createTable.decode(formatted)), value);
  return value as CreateTable<never, LibsqlTableOption>;
};

/** A committed parse error that names the pinned engine. */
const assertRefused = (error: unknown, message: string, offset?: number) => {
  assert.ok(error instanceof ParseError, String(error));
  assert.equal(error.committed, true);
  assert.deepEqual(error.expected, [message]);
  assert.match(error.message, /libSQL 0\.9\.30 \(SQLite 3\.45\.1\)/);
  if (offset !== undefined) {
    assert.equal(error.offset, offset);
  }
};

test("RANDOM ROWID is read in any case and spacing, and written in upper case", () => {
  const value = roundTrip(
    `create table t (id INTEGER primary key) random   Rowid;`,
    `CREATE TABLE "t" ("id" INTEGER PRIMARY KEY) RANDOM ROWID;`,
  );
  assert.deepEqual(value.options, ["RANDOM ROWID"]);
});

test("RANDOM ROWID keeps its order with STRICT and WITHOUT ROWID", () => {
  assert.deepEqual(
    roundTrip(
      `CREATE TABLE t (a INTEGER) STRICT, RANDOM ROWID;`,
      `CREATE TABLE "t" ("a" INTEGER) STRICT, RANDOM ROWID;`,
    ).options,
    ["STRICT", "RANDOM ROWID"],
  );
  assert.deepEqual(
    roundTrip(
      `CREATE TABLE t (a INTEGER) RANDOM ROWID, STRICT;`,
      `CREATE TABLE "t" ("a" INTEGER) RANDOM ROWID, STRICT;`,
    ).options,
    ["RANDOM ROWID", "STRICT"],
  );
  // The pair with WITHOUT ROWID parses: the model refuses it (ADR 0017 Decision 2).
  assert.deepEqual(
    run(createTable.decode(`CREATE TABLE t (a PRIMARY KEY) WITHOUT ROWID, RANDOM ROWID;`)).options,
    ["WITHOUT ROWID", "RANDOM ROWID"],
  );
  for (const source of [
    `CREATE TABLE t (a) RANDOM;`,
    `CREATE TABLE t (a) ROWID RANDOM;`,
    `CREATE TABLE t (a) STRICT RANDOM ROWID;`,
  ]) {
    assert.ok(failure(createTable.decode(source)) instanceof ParseError, source);
  }
});

test("RANDOM ROWID reaches the schema and CREATE TABLE AS takes no option", () => {
  const source = `CREATE TABLE "t" ("a" INTEGER) RANDOM ROWID;\nCREATE INDEX "i" ON "t" ("a");`;
  assert.equal(run(schema.encode(run(schema.decode(source)))), source);
  assert.ok(
    failure(
      grammar.createTableStatement.decode(`CREATE TABLE t AS SELECT 1 RANDOM ROWID;`),
    ) instanceof ParseError,
  );
});

test("SQLite's grammar still refuses RANDOM ROWID", () => {
  const source = `CREATE TABLE "t" ("a" INTEGER) RANDOM ROWID;`;
  assert.ok(failure(sqliteCreateTable.decode(source)) instanceof ParseError);
  const value = run(createTable.decode(source));
  assert.ok(failure(sqliteCreateTable.encode(value as CreateTable)) instanceof EncodeError);
});

test("digit separators are refused in expressions with a committed error at the literal", () => {
  assertRefused(failure(sqlExpression.decode("a + 1_000")), digitSeparatorMessage, 4);
  for (const source of ["1_000", "-1_000", "0x1_F", "1.0_5", "1e1_0", "(1_0)", "abs(1_0)"]) {
    assertRefused(failure(sqlExpression.decode(source)), digitSeparatorMessage);
  }
  for (const source of [
    `CREATE TABLE t (a CHECK (a < 1_000));`,
    `CREATE TABLE t (a, b AS (a * 1_0));`,
    `CREATE VIEW v AS SELECT 1_000;`,
    `CREATE INDEX i ON t (a) WHERE a > 1_0;`,
  ]) {
    assertRefused(failure(schema.decode(source)), digitSeparatorMessage);
  }
  assert.equal(run(sqlExpression.encode(run(sqlExpression.decode("1000 + 0x1F")))), "1000 + 0x1F");
});

test("digit separators are refused in DEFAULT, bare, signed or grouped", () => {
  const offset = `CREATE TABLE t (a `.length;
  for (const value of ["1_000", "-1_000", "+0.0_1", "0xF_F"]) {
    assertRefused(
      failure(createTable.decode(`CREATE TABLE t (a DEFAULT ${value});`)),
      digitSeparatorMessage,
      offset,
    );
  }
  assertRefused(
    failure(createTable.decode(`CREATE TABLE t (a DEFAULT (1_000));`)),
    digitSeparatorMessage,
  );
  roundTrip(
    `CREATE TABLE t (a DEFAULT -1000, b DEFAULT 0xFFFFFFFFFFFFFFFF);`,
    `CREATE TABLE "t" ("a" DEFAULT -1000, "b" DEFAULT 0xFFFFFFFFFFFFFFFF);`,
  );
});

test("the encoder refuses digit separators that SQLite's grammar read", () => {
  for (const source of [
    `CREATE TABLE "t" ("a" DEFAULT 1_000);`,
    `CREATE TABLE "t" ("a" DEFAULT -1_000);`,
    `CREATE TABLE "t" ("a" CHECK ("a" < 1_000));`,
  ]) {
    const value = run(sqliteCreateTable.decode(source));
    const error = failure(createTable.encode(value));
    assert.ok(error instanceof EncodeError, source);
    assert.match(error.message, /libSQL 0\.9\.30/);
  }
});

test("a RAISE message must be a string literal", () => {
  const trigger = (message: string) =>
    `CREATE TRIGGER g BEFORE INSERT ON t BEGIN SELECT RAISE(ABORT, ${message}); END;`;
  const accepted = `CREATE TRIGGER "g" BEFORE INSERT ON "t" BEGIN SELECT RAISE(ABORT, 'no') AS "x"; END;`;
  assert.equal(run(schema.encode(run(schema.decode(accepted)))), accepted);
  assert.equal(
    run(sqlExpression.encode(run(sqlExpression.decode("raise(ignore)")))),
    "RAISE(IGNORE)",
  );
  const offset = trigger("").indexOf("RAISE");
  for (const message of ["'no: ' || NEW.a", "NEW.a", "NULL", "1", "lower('X')"]) {
    assertRefused(failure(schema.decode(trigger(message))), raiseMessageMessage, offset);
    // SQLite's grammar reads it, and the libSQL encoder refuses it.
    const statements = run(sqliteSchema.decode(trigger(message)));
    assert.ok(failure(schema.encode(statements)) instanceof EncodeError, message);
  }
});

test("a RAISE message may be a name or a keyword literal, as SQLite 3.45.1 reads nm there", () => {
  for (const [message, written] of [
    [`"err"`, `"err"`],
    ["err", `"err"`],
    ["[err]", `"err"`],
    ["`err`", `"err"`],
    ["abort", `"abort"`],
    ["current_time", "CURRENT_TIME"],
    ["TRUE", "TRUE"],
  ] as const) {
    const source = `CREATE TRIGGER g BEFORE INSERT ON t BEGIN SELECT RAISE(FAIL, ${message}); END;`;
    const text = run(schema.encode(run(schema.decode(source))));
    assert.match(text, new RegExp(`RAISE\\(FAIL, ${written.replace(/[()]/g, "\\$&")}\\)`), message);
    assert.deepEqual(run(schema.decode(text)), run(schema.decode(source)));
  }
});

test("each call builds a grammar that refuses the same forms", () => {
  const other = libsqlGrammar();
  assert.notEqual(other.expression, grammar.expression);
  assertRefused(failure(document(other.expression, trivia).decode("1_0")), digitSeparatorMessage);
  assert.deepEqual(other.tableOptions, ["WITHOUT ROWID", "STRICT", "RANDOM ROWID"]);
});
