import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { EncodeError, ParseError } from "@uncutsql/codec";
import type { SourceNode } from "@uncutsql/codec";

import { grammar, schema, statementBodyRule } from "../src/index.ts";
import type { StatementMembers } from "../src/index.ts";

const decode = (sql: string) => Effect.runSync(schema.decode(sql));
const encode = (sql: string) => Effect.runSync(schema.encode(decode(sql)));

test("schema files retain table order and SQLite metadata across encoding", () => {
  const source = `-- Semicolons inside literals and comments are not separators.
    CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT DEFAULT ';');
    /* ; */ CREATE TABLE child (id, parent_id REFERENCES parent(id), CHECK (id IN (1, 2)))`;
  const sql = encode(source);
  assert.deepEqual(decode(sql), decode(source));
  assert.deepEqual(
    decode(sql).map((statement) => "name" in statement && statement.name),
    ["parent", "child"],
  );
  const snapshots = [source, sql].map((text) => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(text);
      return [
        database.prepare("PRAGMA table_info(parent)").all(),
        database.prepare("PRAGMA foreign_key_list(child)").all(),
      ];
    } finally {
      database.close();
    }
  });
  assert.deepEqual(snapshots[0], snapshots[1]);
});

test("empty schemas, empty statements and optional final terminators", () => {
  for (const source of ["", " -- comment", "; ; /* ; */ ;"]) {
    assert.deepEqual(decode(source), []);
    assert.equal(encode(source), "");
  }
  for (const source of ["CREATE TABLE t (a)", "; CREATE TABLE t (a); ; -- end"]) {
    assert.equal(encode(source), 'CREATE TABLE "t" ("a");');
  }
});

test("schema files require separators and reject unsupported trailing statements", () => {
  for (const source of [
    "CREATE TABLE a (x) CREATE TABLE b (x)",
    "CREATE TABLE a (x); DELETE FROM a LIMIT 1;",
    "CREATE INDEX idx ON a();",
    "CREATE TABLE a (x); garbage",
  ]) {
    const result = Effect.runSync(Effect.result(schema.decode(source)));
    assert.ok(Result.isFailure(result), source);
    assert.ok(result.failure instanceof ParseError);
  }
});

test("schema errors and source maps retain original file positions", () => {
  const source = "CREATE TABLE a (x);\r\nCREATE TABLE b (y DEFAULT );";
  const result = Effect.runSync(Effect.result(schema.decode(source)));
  assert.ok(Result.isFailure(result));
  assert.equal(result.failure.line, 2);
  assert.equal(result.failure.offset, source.indexOf(")", source.indexOf("DEFAULT")));
  const valid = "-- header\nCREATE TABLE a (x);\nCREATE TABLE b (y);";
  const parsed = Effect.runSync(schema.decodeWithSourceMap(valid));
  assert.deepEqual(
    parsed.sourceMap.map((node) => valid.slice(node.start, node.end)),
    ["CREATE TABLE a (x);", "CREATE TABLE b (y);"],
  );
  const flatten = (nodes: readonly SourceNode[]): readonly SourceNode[] =>
    nodes.flatMap((node) => [node, ...flatten(node.children)]);
  assert.ok(
    flatten(parsed.sourceMap[1]!.children).some(
      (node) => node.kind === "Identifier" && valid.slice(node.start, node.end) === "b",
    ),
  );
});

test("statement dispatch keeps its error messages and positions", () => {
  for (const [source, message] of [
    ["CREATE FOO x", 'Expected TABLE or INDEX or VIEW or TRIGGER or VIRTUAL at 1:8, found "FOO x"'],
    [
      "CREATE UNIQUE FOO",
      'Expected TABLE or INDEX or VIEW or TRIGGER or VIRTUAL at 1:15, found "FOO"',
    ],
    ["CREATE UNIQUE TABLE t (a)", 'Expected TABLE at 1:8, found "UNIQUE TABLE t ("'],
    ["CREATE TEMP INDEX i ON t (a)", 'Expected INDEX at 1:8, found "TEMP INDEX i ON "'],
    ["CREATE VIEW v AS", "Expected SELECT or VALUES at 1:17, found end of input"],
    ["CREATE TRIGGER t", "Expected INSERT or DELETE or UPDATE at 1:17, found end of input"],
    ["DROP SCHEMA s", "The DROP statement at 1:1 is not supported yet"],
  ] satisfies [string, string][]) {
    assert.equal(Effect.runSync(Effect.flip(schema.decode(source))).message, message, source);
  }
});

test("statement kinds dispatch by tag and validate their record at assembly", () => {
  // The tag is checked first: the rest of the node is never read.
  const failure = Effect.runSync(Effect.flip(schema.encode([{ _tag: "CreateSequence" } as never])));
  assert.ok(failure instanceof EncodeError);
  assert.match(failure.message, /No statement member writes CreateSequence/);
  assert.ok(Object.isFrozen(grammar.statements));
  assert.deepEqual(Object.keys(grammar.statements), [
    "TABLE",
    "INDEX",
    "VIEW",
    "TRIGGER",
    "VIRTUAL",
    "BEGIN",
    "COMMIT",
    "END",
    "ROLLBACK",
    "SAVEPOINT",
    "RELEASE",
    "PRAGMA",
    "DROP",
    "ALTER",
    "INSERT",
    "DELETE",
    "UPDATE",
    "SELECT",
    "REPLACE",
    "VALUES",
    "WITH",
    "ANALYZE",
    "REINDEX",
    "VACUUM",
    "ATTACH",
    "DETACH",
    "EXPLAIN",
  ]);
  const { INDEX, TABLE } = grammar.statements;
  // Typed loosely: these calls need not infer member types.
  const rule: (members: StatementMembers) => unknown = statementBodyRule;
  assert.throws(() => rule({ "CREATE TABLE": TABLE! }), TypeError);
  assert.throws(() => rule({ INDEX: INDEX!, KEY: INDEX! }), /CreateIndex in two/);
  assert.doesNotThrow(() => rule({ INDEX: INDEX! }));
});

test("a trailing /* needs a third character to start a SQLite comment", () => {
  const database = new DatabaseSync(":memory:");
  try {
    for (const suffix of ["/*", "/*x", "/**/", "/*/"]) {
      const source = "CREATE TABLE t(a) " + suffix;
      if (suffix === "/*") {
        assert.throws(() => database.prepare(source));
        assert.throws(() => decode(source));
      } else {
        database.prepare(source);
        assert.deepEqual(decode(source), decode("CREATE TABLE t(a)"));
      }
    }
  } finally {
    database.close();
  }
});

test("source maps locate constraint columns, indexed columns and index terms", () => {
  const sql =
    "CREATE TABLE t (a, b, PRIMARY KEY (a COLLATE nocase DESC, b), FOREIGN KEY (b) REFERENCES u (x));\n" +
    "CREATE INDEX i ON t (a COLLATE nocase DESC, b + 1);";
  const parsed = Effect.runSync(schema.decodeWithSourceMap(sql));
  const flatten = (nodes: readonly SourceNode[]): readonly SourceNode[] =>
    nodes.flatMap((node) => [node, ...flatten(node.children)]);
  const texts = (kind: string) =>
    flatten(parsed.sourceMap)
      .filter((node) => node.kind === kind)
      .map((node) => sql.slice(node.start, node.end).trim());
  assert.deepEqual(texts("ConstraintColumns"), ["(a COLLATE nocase DESC, b)", "(b)"]);
  assert.deepEqual(texts("IndexedColumn"), ["a COLLATE nocase DESC", "b"]);
  assert.deepEqual(texts("IndexTerm"), ["a COLLATE nocase DESC", "b + 1"]);
});
