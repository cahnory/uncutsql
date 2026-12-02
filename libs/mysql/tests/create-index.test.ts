import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { createIndex, schema } from "../src/index.ts";
import type { CreateIndex } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const indexes = document(createIndex, trivia);
const schemaDocument = document(schema, trivia);

const roundTrip = (source: string, expected: string): CreateIndex => {
  const value = run(indexes.decode(source));
  const rendered = run(indexes.encode(value));
  assert.equal(rendered, expected, source);
  assert.deepEqual(run(indexes.decode(rendered)), value, source);
  assert.equal(run(indexes.encode(JSON.parse(JSON.stringify(value)))), rendered, source);
  return value;
};

const failure = (source: string): string => {
  const result = run(Effect.result(schemaDocument.decode(source)));
  assert.ok(Result.isFailure(result), `${source} is accepted`);
  return String(result.failure);
};

test("CREATE [UNIQUE] INDEX name ON [db.]table (key_part, …)", () => {
  assert.deepEqual(roundTrip("create index i on t (a)", "CREATE INDEX i ON t (a)"), {
    _tag: "CreateIndex",
    keyParts: [{ column: "a" }],
    name: "i",
    table: "t",
    unique: false,
  });
  assert.deepEqual(
    roundTrip(
      "CREATE UNIQUE INDEX `Uq` ON `Shop`.Items (b)",
      "CREATE UNIQUE INDEX Uq ON Shop.Items (b)",
    ),
    {
      _tag: "CreateIndex",
      database: "Shop",
      keyParts: [{ column: "b" }],
      name: "Uq",
      table: "Items",
      unique: true,
    },
  );
});

test("key parts are those of CREATE TABLE: prefixes, functional parts and orders", () => {
  const value = roundTrip(
    "CREATE INDEX i ON t (a(10) DESC, b ASC, (lower(c)) DESC, (d + 1))",
    "CREATE INDEX i ON t (a(10) DESC, b ASC, (lower(c)) DESC, (d + 1))",
  );
  assert.deepEqual(value.keyParts.slice(0, 2), [
    { column: "a", length: 10, order: "DESC" },
    { column: "b", order: "ASC" },
  ]);
  assert.ok("expression" in value.keyParts[2]! && value.keyParts[2].order === "DESC");
});

test("FULLTEXT, SPATIAL, USING, index options and ALGORITHM/LOCK are named errors", () => {
  for (const [source, form] of [
    ["CREATE FULLTEXT INDEX f ON t (b)", "FULLTEXT"],
    ["CREATE SPATIAL INDEX s ON t (g)", "SPATIAL"],
    [
      "CREATE INDEX i USING HASH ON t (a)",
      "USING HASH \\(InnoDB in MySQL builds a BTREE index and does not keep the type\\)",
    ],
    [
      "CREATE INDEX i ON t (a) USING HASH",
      "USING HASH \\(InnoDB in MySQL builds a BTREE index and does not keep the type\\)",
    ],
    ["CREATE INDEX i ON t (a) USING RTREE", "USING RTREE"],
    ["CREATE INDEX i USING BTREE ON t (a) USING BTREE", "a second USING on the same index"],
    ["CREATE INDEX i ON t (a) COMMENT 'x'", "COMMENT"],
    ["CREATE INDEX i ON t (a) INVISIBLE", "INVISIBLE"],
    ["CREATE INDEX i ON t (a) KEY_BLOCK_SIZE = 8", "KEY_BLOCK_SIZE"],
    ["CREATE INDEX i ON t (a) ALGORITHM = INPLACE", "ALGORITHM"],
    ["CREATE INDEX i ON t (a) LOCK = NONE", "LOCK"],
  ] as const) {
    assert.match(failure(source), new RegExp(`${form} is not supported`), source);
  }
});

test("a name, ON, a one- or two-part table and key parts are required", () => {
  for (const source of [
    "CREATE INDEX ON t (a)",
    "CREATE INDEX i t (a)",
    "CREATE INDEX i ON t",
    "CREATE INDEX i ON t ()",
    "CREATE INDEX i ON a.b.c (x)",
    "CREATE UNIQUE TABLE t (a INT)",
    "CREATE INDEX IF NOT EXISTS i ON t (a)",
  ]) {
    assert.ok(failure(source).length > 0, source);
  }
});

test("the schema dispatches CREATE [UNIQUE] INDEX", () => {
  const statements = run(
    schemaDocument.decode(
      "CREATE TABLE t (a INT); CREATE UNIQUE INDEX u ON t (a); CREATE INDEX i ON t (a);",
    ),
  );
  assert.deepEqual(
    statements.map((statement) => statement._tag),
    ["CreateTable", "CreateIndex", "CreateIndex"],
  );
  assert.equal(
    run(schemaDocument.encode(statements)),
    "CREATE TABLE t (\n  a INT\n);\nCREATE UNIQUE INDEX u ON t (a);\nCREATE INDEX i ON t (a);",
  );
});
