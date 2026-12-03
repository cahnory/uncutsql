import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { statementRule } from "../src/codecs/schema.ts";
import { createSchema, grammar, schema, statement } from "../src/index.ts";
import type { CreateSchema, Statement } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const decode = <A>(codec: Codec<A>, source: string) =>
  run(Effect.result(document(codec, trivia).decode(source)));

const parse = <A>(codec: Codec<A>, source: string): A => {
  const result = decode(codec, source);
  assert.ok(Result.isSuccess(result), `${source}: ${String(result)}`);
  return result.success as A;
};

const format = <A>(codec: Codec<A>, value: A): string => run(codec.encode(value));

/** Asserts a committed ParseError naming `message` at `offset`. */
const committed = <A>(codec: Codec<A>, source: string, message: string, offset: number): void => {
  const result = decode(codec, source);
  assert.ok(Result.isFailure(result), `${source} should fail`);
  const error: unknown = result.failure;
  assert.ok(error instanceof ParseError && error.committed, `${source} fails committed`);
  assert.ok(error.expected.includes(message), `${source}: ${JSON.stringify(error.expected)}`);
  assert.equal(error.offset, offset, `${source} offset`);
};

test("CREATE SCHEMA keeps the name's spelling and IF NOT EXISTS", () => {
  assert.deepEqual(parse(createSchema, 'create schema if not exists "Sales"'), {
    _tag: "CreateSchema",
    ifNotExists: true,
    name: "Sales",
  } satisfies CreateSchema);
  assert.equal(
    format(createSchema, parse(createSchema, "CREATE SCHEMA `a b`")),
    'CREATE SCHEMA "a b"',
  );
  assert.equal(
    format(createSchema, parse(createSchema, "CREATE SCHEMA main")),
    "CREATE SCHEMA main",
  );
});

test("CREATE SCHEMA refuses OR REPLACE, qualified names and AUTHORIZATION by name", () => {
  committed(createSchema, "CREATE OR REPLACE SCHEMA s", "OR REPLACE is not supported", 7);
  committed(
    createSchema,
    "CREATE SCHEMA memory.s",
    "catalog-qualified and nested-schema names are not supported",
    20,
  );
  committed(createSchema, "CREATE SCHEMA s AUTHORIZATION u", "AUTHORIZATION is not supported", 16);
});

const failureOf = (text: string): string => {
  const result = decode(statement, text);
  assert.ok(Result.isFailure(result), text);
  return result.failure.message;
};

test("statements dispatch on the keyword after CREATE and its modifiers", () => {
  assert.equal(parse(statement, "CREATE SCHEMA s")._tag, "CreateSchema");
  assert.equal(parse(statement, "CREATE TABLE t (a INTEGER)")._tag, "CreateTable");
  // Modifiers reach the member, which names them.
  committed(statement, "CREATE OR REPLACE TABLE t (a INTEGER)", "OR REPLACE is not supported", 7);
  committed(
    statement,
    "CREATE TEMPORARY TABLE t (a INTEGER)",
    "TEMPORARY tables are not supported",
    7,
  );
  assert.equal(parse(statement, "CREATE INDEX i ON t (a)")._tag, "CreateIndex");
  assert.equal(parse(statement, "create  unique index i ON t (a)")._tag, "CreateIndex");
  committed(statement, "CREATE OR REPLACE INDEX i ON t (a)", "OR REPLACE is not supported", 7);
  assert.equal(parse(statement, "CREATE VIEW v AS SELECT a FROM t")._tag, "CreateView");
  committed(
    statement,
    "CREATE TEMP VIEW v AS SELECT a FROM t",
    "TEMPORARY views are not supported",
    7,
  );
  committed(statement, "CREATE SEQUENCE s", "supported syntax", 0);
  assert.match(
    failureOf("CREATE SEQUENCE s"),
    /^The CREATE SEQUENCE statement at 1:1 is not supported yet$/,
  );
  assert.match(failureOf("create  unique macro m() AS 1"), /^The CREATE MACRO statement/);
  assert.match(failureOf("ALTER TABLE t ADD COLUMN a INTEGER"), /^The ALTER TABLE statement/);
  assert.match(failureOf("DROP SEQUENCE s"), /^The DROP SEQUENCE statement/);
  assert.match(failureOf("SELECT 1"), /^The SELECT statement/);
  assert.match(failureOf("ROLLBACK"), /^The ROLLBACK statement/);
  // An unknown tag fails to encode.
  const unknown = run(
    Effect.result(statement.encode({ _tag: "CreateSequence" } as unknown as Statement)),
  );
  assert.ok(Result.isFailure(unknown));
});

test("a keyword or tag claimed by two statement members throws", () => {
  const members = grammar.statements;
  assert.throws(
    () =>
      statementRule(
        { ...members, TABLE: { ...members.TABLE, keywords: ["schema"] } } as typeof members,
        trivia,
      ),
    /schema in two statement members/,
  );
  assert.throws(
    () =>
      statementRule(
        {
          ...members,
          TABLE: { ...members.TABLE, tags: { CreateSchema: true } },
        } as unknown as typeof members,
        trivia,
      ),
    /CreateSchema in two statement members/,
  );
});

test("a schema document allows empty statements and an optional final semicolon", () => {
  const source = ";; -- lead\nCREATE SCHEMA s ;; /* c */ CREATE TABLE s.t (a INTEGER)";
  const statements = parse(schema, source);
  assert.deepEqual(
    statements.map((value) => value._tag),
    ["CreateSchema", "CreateTable"],
  );
  assert.equal(format(schema, statements), "CREATE SCHEMA s;\nCREATE TABLE s.t (\n  a INTEGER\n);");
  assert.deepEqual(parse(schema, ""), []);
  assert.deepEqual(parse(schema, " ; ;\n"), []);
  committed(schema, "CREATE SCHEMA a CREATE SCHEMA b", '";" between statements', 16);
  assert.ok(Result.isFailure(run(Effect.result(schema.encode({} as readonly Statement[])))));
});

test("the document's source map has one node per statement", () => {
  const source = "CREATE SCHEMA s;\n;CREATE TABLE t (a INTEGER);";
  const result = run(document(schema, trivia).decodeWithSourceMap(source));
  const nodes = result.sourceMap.map((node) => [node.kind, source.slice(node.start, node.end)]);
  assert.deepEqual(nodes, [
    ["CreateSchema", "CREATE SCHEMA s;"],
    ["CreateTable", "CREATE TABLE t (a INTEGER);"],
  ]);
});
