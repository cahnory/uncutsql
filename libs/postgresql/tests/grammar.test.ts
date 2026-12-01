import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document, make } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { assemblePostgresqlGrammar, postgresqlGrammarRules } from "../src/grammar.ts";
import { expression, grammar, postgresqlGrammar, query } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

test("postgresqlGrammar returns a frozen record, distinct on every call", () => {
  const first = postgresqlGrammar();
  const second = postgresqlGrammar();
  assert.ok(Object.isFrozen(first));
  assert.ok(Object.isFrozen(first.lexicon));
  assert.notEqual(first, second);
  assert.notEqual(first.expression, second.expression);
  assert.notEqual(first.defaultExpression, second.defaultExpression);
  assert.notEqual(first.names, second.names);
  assert.notEqual(first.typeName, second.typeName);
  assert.equal(expression, grammar.expression);
  assert.throws(() => {
    (first as { expression: unknown }).expression = undefined;
  }, TypeError);
  assert.throws(() => (first.lexicon.reserved as Set<string>).add("foo"), TypeError);
  // Both instances read and write alike.
  const source = "CASE WHEN a IS NULL THEN coalesce(b, 0) ELSE -c::int END";
  const left = document(first.expression);
  const right = document(second.expression);
  assert.deepEqual(run(left.decode(source)), run(right.decode(source)));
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
  const instance = assemblePostgresqlGrammar({
    expressionFamily: (rules) => {
      called("expressionFamily");
      return postgresqlGrammarRules.expressionFamily(rules);
    },
    expressionMembers: (context, lexical, subquery) => {
      called("expressionMembers");
      // Every operand codec a member requests goes through here.
      const at = (minimum: number) => {
        requested++;
        return counted(context.at(minimum));
      };
      // Subqueries read the query through this wrapper, so their reads are counted too.
      return postgresqlGrammarRules.expressionMembers(
        { ...context, at },
        lexical,
        counted(subquery),
      );
    },
    postgresNames: (lexicon) => {
      called("postgresNames");
      return postgresqlGrammarRules.postgresNames(lexicon);
    },
    query: (rules) => {
      called("query");
      // The query reads the expression through this wrapper, so its reads are counted too.
      return postgresqlGrammarRules.query({ ...rules, expression: counted(rules.expression) });
    },
    typeName: () => {
      called("typeName");
      return counted(postgresqlGrammarRules.typeName());
    },
  });
  assert.equal(decodes, 0);
  assert.equal(encodes, 0);
  // Names and the type name once; the member record once per mode (full and b_expr).
  const assembled = Object.fromEntries(calls);
  assert.deepEqual(assembled, {
    expressionFamily: 1,
    expressionMembers: 2,
    postgresNames: 1,
    query: 1,
    typeName: 1,
  });
  const requestedAtAssembly = requested;
  assert.ok(requestedAtAssembly > 0);

  const corpus = [
    "CASE WHEN a IS NULL THEN coalesce(b, 0) ELSE -c::int END",
    "f(g(h(1 + 2 * (3 - 4)))) || 'x' = ARRAY[1, 2]::text",
    "a NOT BETWEEN 1 AND 2 OR b IN (1, 2) AND NOT c LIKE 'x' ESCAPE '!'",
    "CAST(DATE '2026-01-01' AS timestamp) IS DISTINCT FROM now()",
    'a COLLATE "C" || s.t.b',
  ];
  // DEFAULT forbids subqueries, so these round-trip through the full expression only.
  const subqueries = [
    "NOT EXISTS (SELECT 1 FROM t WHERE t.a IN (SELECT b FROM u)) = (SELECT ARRAY(SELECT 1))",
  ];
  const codec = document(instance.expression);
  const restricted = document(instance.defaultExpression);
  const queries = [
    "SELECT DISTINCT t.*, a + 1 AS b FROM s.t JOIN u USING (id) LEFT JOIN v ON v.x = t.x WHERE a > 0",
    "SELECT a, count(*) FROM t GROUP BY a HAVING count(*) > 1 UNION ALL SELECT b, 1 FROM u",
    "SELECT a INTERSECT SELECT b EXCEPT SELECT c ORDER BY 1 DESC NULLS LAST LIMIT 1 OFFSET 2",
    "SELECT (SELECT max(b) FROM u WHERE u.a = t.a) FROM t WHERE EXISTS (SELECT 1 FROM v)",
  ];
  const queryCodec = document(instance.query);
  const roundTrip = () => {
    for (const source of queries) {
      const value = run(queryCodec.decode(source));
      assert.deepEqual(value, run(document(query).decode(source)), source);
      assert.equal(run(queryCodec.encode(value)), source);
    }
    for (const source of corpus) {
      const value = run(codec.decode(source));
      assert.deepEqual(value, run(document(expression).decode(source)), source);
      const rendered = run(codec.encode(value));
      assert.deepEqual(run(codec.decode(rendered)), value, source);
      assert.deepEqual(run(restricted.decode(run(restricted.encode(value)))), value, source);
    }
    for (const source of subqueries) {
      const value = run(codec.decode(source));
      assert.deepEqual(value, run(document(expression).decode(source)), source);
      assert.equal(run(codec.encode(value)), source);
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
