import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { EncodeError, ParseError } from "@uncutsql/codec";

import {
  createTable,
  createTableStatement,
  grammar,
  schema,
  sqliteGrammar,
  sqliteTableOptions,
} from "../src/index.ts";
import type { CreateTable, TableOption } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const failure = <A, E>(effect: Effect.Effect<A, E>): E => {
  const result = Effect.runSync(Effect.result(effect));
  assert.ok(Result.isFailure(result));
  return result.failure;
};

// A made-up option, so the test depends on no dialect derived from SQLite.
const foo = sqliteGrammar({ tableOptions: (base) => [...base, "FOO BAR"] });
const table = `CREATE TABLE "t" ("a" INTEGER) STRICT, FOO BAR`;

test("a tableOptions override reaches createTable, createTableStatement and the schema", () => {
  const created = run(foo.createTable.decode(`${table};`));
  assert.deepEqual(created.options, ["STRICT", "FOO BAR"]);
  assert.equal(run(foo.createTable.encode(created)), `${table};`);
  assert.deepEqual(run(foo.createTableStatement.decode(`${table};`)), created);
  assert.equal(run(foo.createTableStatement.encode(created)), `${table};`);
  const source = `${table};\nCREATE INDEX "i" ON "t" ("a");`;
  const statements = run(foo.schema.decode(source));
  assert.deepEqual(statements[0], created);
  assert.equal(run(foo.schema.encode(statements)), source);
  // Options keep SQLite's reading: any case and spacing, either order, repeated.
  assert.deepEqual(
    run(foo.createTable.decode(`create table t (a) foo   bar, without rowid, foo bar;`)).options,
    ["FOO BAR", "WITHOUT ROWID", "FOO BAR"],
  );
  // CREATE TABLE AS takes no options in either grammar.
  assert.ok(
    failure(foo.createTableStatement.decode(`CREATE TABLE t AS SELECT 1 FOO BAR;`)) instanceof
      ParseError,
  );
});

test("the default grammar is independent from a grammar with a tableOptions override", () => {
  assert.deepEqual(foo.tableOptions, ["WITHOUT ROWID", "STRICT", "FOO BAR"]);
  assert.deepEqual(grammar.tableOptions, ["WITHOUT ROWID", "STRICT"]);
  assert.deepEqual(sqliteTableOptions, ["WITHOUT ROWID", "STRICT"]);
  assert.equal(createTable, grammar.createTable);
  assert.equal(createTableStatement, grammar.createTableStatement);
  assert.equal(schema, grammar.schema);
  assert.ok(failure(createTable.decode(`${table};`)) instanceof ParseError);
  assert.ok(failure(createTableStatement.decode(`${table};`)) instanceof ParseError);
  assert.ok(failure(schema.decode(`${table};`)) instanceof ParseError);
  const fooTable = run(foo.createTable.decode(`${table};`));
  const written = failure(createTable.encode(fooTable as CreateTable));
  assert.ok(written instanceof EncodeError);
  // The default options still read and write.
  const strict = `CREATE TABLE "t" ("a" INTEGER) WITHOUT ROWID, STRICT;`;
  assert.equal(run(createTable.encode(run(createTable.decode(strict)))), strict);
  assert.equal(run(foo.createTable.encode(run(foo.createTable.decode(strict)))), strict);
});

test("a tableOptions override can remove an option, and its list is copied", () => {
  // Typed as `foo`'s options, so that the test checks no other grammar type.
  const list: ["FOO BAR" | TableOption, ...("FOO BAR" | TableOption)[]] = ["STRICT"];
  const received: { base?: unknown } = {};
  const strictOnly = sqliteGrammar({
    tableOptions: (base) => {
      received.base = base;
      return list;
    },
  });
  assert.equal(received.base, sqliteTableOptions);
  assert.ok(Object.isFrozen(sqliteTableOptions));
  list.push("WITHOUT ROWID");
  list[0] = "FOO BAR";
  assert.deepEqual(strictOnly.tableOptions, ["STRICT"]);
  assert.ok(Object.isFrozen(strictOnly.tableOptions));
  assert.ok(run(strictOnly.createTable.decode(`CREATE TABLE t (a) STRICT;`)));
  for (const option of ["WITHOUT ROWID", "FOO BAR"]) {
    assert.ok(
      failure(strictOnly.createTable.decode(`CREATE TABLE t (a) ${option};`)) instanceof ParseError,
    );
  }
  assert.ok(run(createTable.decode(`CREATE TABLE t (a) WITHOUT ROWID;`)));
});
