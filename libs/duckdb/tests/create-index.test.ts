import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";

import { indexMessages } from "../src/codecs/create-index.ts";
import { createIndex } from "../src/index.ts";
import type { CreateIndex } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const codec = document(createIndex, trivia);

const decode = (source: string) => run(Effect.result(codec.decode(source)));

const parse = (source: string): CreateIndex => {
  const result = decode(source);
  assert.ok(Result.isSuccess(result), `${source}: ${String(result)}`);
  return result.success as CreateIndex;
};

const format = (source: string): string => run(createIndex.encode(parse(source)));

/** Asserts a committed ParseError naming `message` at `offset`. */
const committed = (source: string, message: string, offset: number): void => {
  const result = decode(source);
  assert.ok(Result.isFailure(result), `${source} should fail`);
  const error: unknown = result.failure;
  assert.ok(error instanceof ParseError && error.committed, `${source} fails committed`);
  assert.ok(error.expected.includes(message), `${source}: ${JSON.stringify(error.expected)}`);
  assert.equal(error.offset, offset, `${source} offset`);
};

test("CREATE INDEX reads column and parenthesized expression terms", () => {
  assert.deepEqual(parse('create unique index "ById" on S.t ("Id", (lower(v)))'), {
    _tag: "CreateIndex",
    name: "ById",
    schema: "S",
    table: "t",
    terms: [
      { column: "Id" },
      {
        expression: {
          _tag: "FunctionCall",
          arguments: [{ _tag: "ColumnReference", path: ["v"] }],
          name: "lower",
        },
      },
    ],
    unique: true,
  } satisfies CreateIndex);
  assert.deepEqual(parse("CREATE INDEX i ON t (a)"), {
    _tag: "CreateIndex",
    name: "i",
    table: "t",
    terms: [{ column: "a" }],
    unique: false,
  } satisfies CreateIndex);
});

test("CREATE INDEX formats with parenthesized expressions and canonical spacing", () => {
  assert.equal(format("create index i on t(a,(b+1))"), "CREATE INDEX i ON t (a, (b + 1))");
  assert.equal(
    format("CREATE UNIQUE INDEX `I x` ON s.t ((p.x), ((v)), (l[1]))"),
    'CREATE UNIQUE INDEX "I x" ON s.t ((p.x), (v), (l[1]))',
  );
  assert.equal(
    format('CREATE INDEX "select" ON t (generated)'),
    'CREATE INDEX "select" ON t ("generated")',
  );
});

test("CREATE INDEX refuses the forms outside the subset by name", () => {
  committed("CREATE OR REPLACE INDEX i ON t (a)", "OR REPLACE is not supported", 7);
  committed("CREATE INDEX IF NOT EXISTS i ON t (a)", indexMessages.ifNotExists, 13);
  committed("CREATE INDEX i ON t USING ART (a)", indexMessages.using, 20);
  committed("CREATE INDEX i ON t (a) WITH (x = 1)", indexMessages.options, 24);
  committed("CREATE INDEX i ON t (a) WHERE a > 0", indexMessages.where, 24);
  committed("CREATE INDEX i ON t (a DESC)", indexMessages.order, 23);
  committed("CREATE INDEX i ON t ((a) ASC)", indexMessages.order, 25);
  committed("CREATE INDEX i ON t (a NULLS FIRST)", indexMessages.order, 23);
  committed("CREATE INDEX i ON t (a COLLATE nocase)", "COLLATE is not supported", 23);
  committed("CREATE INDEX i ON t (lower(a))", indexMessages.term, 26);
  committed("CREATE INDEX i ON t (a + 1)", indexMessages.term, 23);
  committed("CREATE INDEX i ON t (s.x)", indexMessages.term, 22);
  committed("CREATE INDEX i ON t (1)", indexMessages.term, 21);
  committed(
    "CREATE INDEX i ON a.b.c (x)",
    "catalog-qualified and nested-schema names are not supported",
    21,
  );
  committed("CREATE INDEX i ON t ((SELECT 1))", "subqueries are not supported", 22);
});

test("CREATE INDEX requires a name, a table and at least one term", () => {
  for (const source of [
    "CREATE INDEX ON t (a)",
    "CREATE INDEX s.i ON t (a)",
    "CREATE INDEX i ON t",
    "CREATE INDEX i ON t ()",
    "CREATE INDEX i ON t (a,)",
    "CREATE INDEX i ON t (())",
  ]) {
    assert.ok(Result.isFailure(decode(source)), source);
  }
  const failure = run(
    Effect.result(
      createIndex.encode({ _tag: "CreateIndex", name: "i", table: "t", terms: [], unique: false }),
    ),
  );
  assert.ok(Result.isFailure(failure));
  const flag = run(
    Effect.result(
      createIndex.encode({
        _tag: "CreateIndex",
        name: "i",
        table: "t",
        terms: [{ column: "a" }],
      } as never),
    ),
  );
  assert.ok(Result.isFailure(flag));
});
