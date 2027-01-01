import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document, make } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { assembleMysqlGrammar, mysqlGrammar, mysqlGrammarRules } from "../src/grammar.ts";
import { expression, grammar } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

test("mysqlGrammar returns a frozen record, distinct on every call", () => {
  const first = mysqlGrammar();
  const second = mysqlGrammar();
  assert.ok(Object.isFrozen(first));
  assert.ok(Object.isFrozen(first.lexicon));
  assert.deepEqual(Object.keys(first).sort(), [
    "alterDatabase",
    "alterTable",
    "alterTableAction",
    "castType",
    "columnAttribute",
    "columnAttributes",
    "columnDefinition",
    "createDatabase",
    "createIndex",
    "createTable",
    "createView",
    "dataStatements",
    "declareExternalTable",
    "dropDatabase",
    "dropTable",
    "dropView",
    "expression",
    "identifier",
    "lexicon",
    "query",
    "renameTable",
    "schema",
    "statement",
    "statements",
    "tableElement",
    "tableElements",
    "tableOption",
    "tableOptions",
    "typeName",
  ]);
  assert.notEqual(first, second);
  assert.notEqual(first.expression, second.expression);
  assert.notEqual(first.castType, second.castType);
  assert.notEqual(first.typeName, second.typeName);
  assert.notEqual(first.lexicon, second.lexicon);
  assert.equal(expression, grammar.expression);
  assert.throws(() => {
    (first as { expression: unknown }).expression = undefined;
  }, TypeError);
  assert.throws(() => (first.lexicon.reserved as Set<string>).add("FOO"), TypeError);
  // Both instances read and write alike.
  const source = "CASE WHEN a IS NULL THEN coalesce(b, 0) ELSE -CAST(c AS SIGNED) END";
  const left = document(first.expression);
  const right = document(second.expression);
  assert.deepEqual(run(left.decode(source)), run(right.decode(source)));
});

test("the expression member record is frozen and keyed by node tag", () => {
  let record: object | undefined;
  assembleMysqlGrammar({
    ...mysqlGrammarRules,
    expressionFamily: (rules) =>
      mysqlGrammarRules.expressionFamily({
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
  for (const tag of ["BinaryExpression", "CaseExpression", "Exists", "Subquery", "Regexp"]) {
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
  const instance = assembleMysqlGrammar({
    castType: (castTypes) => {
      called("castType");
      return counted(mysqlGrammarRules.castType(castTypes));
    },
    expressionFamily: (rules) => {
      called("expressionFamily");
      return mysqlGrammarRules.expressionFamily(rules);
    },
    expressionMembers: (context, lexical, subqueries) => {
      called("expressionMembers");
      // Every operand codec a member requests goes through here.
      const at = (maximum: number) => {
        requested++;
        return counted(context.at(maximum));
      };
      return mysqlGrammarRules.expressionMembers({ ...context, at }, lexical, subqueries);
    },
    mysqlNames: (lexicon) => {
      called("mysqlNames");
      return mysqlGrammarRules.mysqlNames(lexicon);
    },
    query: (rules) => {
      called("query");
      return mysqlGrammarRules.query(rules);
    },
    typeName: () => {
      called("typeName");
      return counted(mysqlGrammarRules.typeName());
    },
  });
  assert.equal(decodes, 0);
  assert.equal(encodes, 0);
  const assembled = Object.fromEntries(calls);
  assert.deepEqual(assembled, {
    castType: 1,
    expressionFamily: 1,
    expressionMembers: 1,
    mysqlNames: 1,
    query: 1,
    typeName: 1,
  });
  const requestedAtAssembly = requested;
  assert.ok(requestedAtAssembly > 0);

  const corpus = [
    "CASE WHEN a IS NULL THEN coalesce(b, 0) ELSE -CAST(c AS DECIMAL(8, 2)) END",
    "f(g(h(1 + 2 * (3 - 4)))) = 'x' COLLATE utf8mb4_bin",
    "a NOT BETWEEN 1 AND 2 OR b IN (1, 2) AND NOT c LIKE 'x' ESCAPE '!'",
    "a XOR b OR db.t.c IS NOT UNKNOWN",
    "CAST(DATE '2026-01-01' AS DATETIME(6)) <=> CURRENT_TIMESTAMP(3)",
    "COUNT(DISTINCT a) DIV 2 + IF(b, LEFT(c, 1), UTC_DATE)",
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
