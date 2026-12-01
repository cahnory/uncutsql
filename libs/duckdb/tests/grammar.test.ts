import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document, make } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { assembleDuckdbGrammar, duckdbGrammar, duckdbGrammarRules } from "../src/grammar.ts";
import { expression, grammar, typeName } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

test("duckdbGrammar returns a frozen record, distinct on every call", () => {
  const first = duckdbGrammar();
  const second = duckdbGrammar();
  assert.ok(Object.isFrozen(first));
  assert.ok(Object.isFrozen(first.lexicon));
  assert.deepEqual(Object.keys(first).sort(), [
    "columnAttribute",
    "columnAttributes",
    "columnDefinition",
    "createIndex",
    "createSchema",
    "createTable",
    "createView",
    "expression",
    "lexical",
    "lexicon",
    "query",
    "schema",
    "statement",
    "statements",
    "tableConstraints",
    "tableElement",
    "typeName",
  ]);
  assert.notEqual(first, second);
  assert.notEqual(first.expression, second.expression);
  assert.notEqual(first.typeName, second.typeName);
  assert.notEqual(first.lexicon, second.lexicon);
  assert.equal(expression, grammar.expression);
  assert.equal(typeName, grammar.typeName);
  assert.throws(() => {
    (first as { expression: unknown }).expression = undefined;
  }, TypeError);
  assert.throws(() => (first.lexicon.reserved as Set<string>).add("foo"), TypeError);
  // Both instances read and write alike.
  const source = "CASE WHEN a IS NULL THEN coalesce(b, 0) ELSE -CAST(c AS STRUCT(x INT[])) END";
  const left = document(first.expression);
  const right = document(second.expression);
  assert.deepEqual(run(left.decode(source)), run(right.decode(source)));
});

test("the expression member record is frozen and keyed by node tag", () => {
  let record: object | undefined;
  assembleDuckdbGrammar({
    ...duckdbGrammarRules,
    expressionFamily: (rules) =>
      duckdbGrammarRules.expressionFamily({
        ...rules,
        members: (context) => {
          const members = rules.members(context);
          record = members;
          return members;
        },
      }),
  });
  assert.ok(record !== undefined && Object.isFrozen(record));
  const keys = Object.keys(record);
  for (const tag of ["BinaryExpression", "CaseExpression", "CastExpression", "MapConstructor"]) {
    assert.ok(keys.includes(tag), tag);
  }
  // Subquery rejections come first, from their own record.
  assert.deepEqual(keys.slice(0, 2), ["Exists", "Subquery"]);
});

test("assembly runs no decoder; reading and writing build no codec", () => {
  const calls = new Map<string, number>();
  let decodes = 0;
  let encodes = 0;
  let requested = 0;
  const called = (name: string) => calls.set(name, (calls.get(name) ?? 0) + 1);
  const counted = <A>(codec: Codec<A>): Codec<A> =>
    make<A>({
      decode: (cursor) => {
        decodes++;
        return codec.decode(cursor);
      },
      encode: (value) => {
        encodes++;
        return codec.encode(value);
      },
    });
  const instance = assembleDuckdbGrammar({
    columnAttributes: (lexical) => {
      called("columnAttributes");
      return duckdbGrammarRules.columnAttributes(lexical);
    },
    duckdbNames: (lexicon) => {
      called("duckdbNames");
      return duckdbGrammarRules.duckdbNames(lexicon);
    },
    expressionFamily: (rules) => {
      called("expressionFamily");
      return duckdbGrammarRules.expressionFamily(rules);
    },
    expressionMembers: (context, lexical, subqueries) => {
      called("expressionMembers");
      // Every operand codec a member requests goes through here.
      const at = (maximum: number) => {
        requested++;
        return counted(context.at(maximum));
      };
      return duckdbGrammarRules.expressionMembers({ ...context, at }, lexical, subqueries);
    },
    query: (rules) => {
      called("query");
      return duckdbGrammarRules.query(rules);
    },
    statements: (codecs) => {
      called("statements");
      return duckdbGrammarRules.statements(codecs);
    },
    tableConstraints: (lexical) => {
      called("tableConstraints");
      return duckdbGrammarRules.tableConstraints(lexical);
    },
    typeName: (input) => {
      called("typeName");
      return counted(duckdbGrammarRules.typeName(input));
    },
  });
  assert.equal(decodes, 0);
  assert.equal(encodes, 0);
  const assembled = Object.fromEntries(calls);
  assert.deepEqual(assembled, {
    columnAttributes: 1,
    duckdbNames: 1,
    expressionFamily: 1,
    expressionMembers: 1,
    query: 1,
    statements: 1,
    tableConstraints: 1,
    typeName: 1,
  });
  const requestedAtAssembly = requested;
  assert.ok(requestedAtAssembly > 0);

  const corpus = [
    "CASE WHEN a IS NULL THEN coalesce(b, 0) ELSE -CAST(c AS DECIMAL(8, 2)) END",
    "f(g(h(1 + 2 * (3 - 4)))) = 'x' || y",
    "a NOT BETWEEN 1 AND 2 OR b IN (1, 2) AND NOT c ILIKE 'x' ESCAPE '!'",
    "t.s.f[1]::STRUCT(k MAP(VARCHAR, INTEGER[])) IS NOT DISTINCT FROM {'k': MAP {'a': [1]}}",
    "TIMESTAMPTZ '2026-01-01' > CURRENT_TIMESTAMP AND count(DISTINCT a) // 2 <> 0",
    "x IN (1) IN (TRUE) IS NULL",
  ];
  const codec = document(instance.expression);
  const roundTrip = () => {
    for (const source of corpus) {
      const value = run(codec.decode(source));
      assert.deepEqual(value, run(document(expression).decode(source)), source);
      const rendered = run(codec.encode(value));
      assert.deepEqual(run(codec.decode(rendered)), value, source);
    }
  };
  roundTrip();
  assert.ok(decodes > 0 && encodes > 0);
  // No factory ran and no operand codec was requested while reading or writing.
  assert.deepEqual(Object.fromEntries(calls), assembled);
  assert.equal(requested, requestedAtAssembly);
  roundTrip();
  assert.deepEqual(Object.fromEntries(calls), assembled);
  assert.equal(requested, requestedAtAssembly);
});
