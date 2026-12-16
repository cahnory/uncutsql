// Every operator, resolved by the catalog (ADR 0057 Decision 2.6, PGE-06-3): their lowering in the
// data-flow model. Parsing is in `expression.test.ts`, typing in `query-result-types.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { DataFlow, ValueExpression } from "@uncutsql/core";

import { lastFlow, verdict } from "./fit-verdict.ts";

const structure = `CREATE TABLE t (
  id integer PRIMARY KEY, c text, d text NOT NULL, n integer, ok boolean, j jsonb, ia integer[]
);`;
const flow = (sql: string): DataFlow => lastFlow(`${structure}${sql};`);
const t = { name: "t", schema: "public" };
const reads = (...names: string[]) => names.map((column) => ({ column, table: t }));
const shape = (where: string) => flow(`DELETE FROM t WHERE ${where}`).rows.shape;
const valueOf = (expression: string): ValueExpression =>
  flow(`UPDATE t SET ok = ${expression}`).assignments[0]!.value;

test("a regex, SIMILAR TO or other new predicate is an OpaqueCondition over its reads", () => {
  for (const where of [
    "c ~ 'x'",
    "c ~* 'x'",
    "c !~ 'x'",
    "c !~* 'x'",
    "c SIMILAR TO 'x%'",
    "c NOT SIMILAR TO 'x#%' ESCAPE '#'",
    "c ^@ 'x'",
    "c OPERATOR(pg_catalog.~) 'x'",
    "j @> '{}'",
    "ia && ARRAY[1]",
    "j @? '$.a'",
    "c IS NFC NORMALIZED",
    "ok IS UNKNOWN",
    "n BETWEEN SYMMETRIC 2 AND 1",
  ]) {
    const found = shape(where);
    assert.equal(found._tag, "Filtered", where);
    assert.equal(
      (found as { condition: { _tag: string } }).condition._tag,
      "OpaqueCondition",
      where,
    );
  }
  assert.deepEqual(shape("c ~ 'x'"), {
    _tag: "Filtered",
    condition: { _tag: "OpaqueCondition", reads: reads("c") },
  });
  // Combined, each operand keeps its own reads.
  assert.deepEqual(shape("c ~ 'x' AND NOT (j @> '{}')"), {
    _tag: "Filtered",
    condition: {
      _tag: "And",
      conditions: [
        { _tag: "OpaqueCondition", reads: reads("c") },
        { _tag: "Not", condition: { _tag: "OpaqueCondition", reads: reads("j") } },
      ],
    },
  });
});

test("only what reduces exactly to the existing vocabulary is lowered", () => {
  assert.equal((shape("c ISNULL") as { condition: { _tag: string } }).condition._tag, "IsNull");
  const notnull = (shape("c NOTNULL") as { condition: { negated: boolean } }).condition;
  assert.equal(notnull.negated, true);
  assert.equal((shape("c != 'x'") as { condition: { op: string } }).condition.op, "!=");
  // `OPERATOR(schema.op)` may name another schema's operator, so it is never the comparison.
  assert.equal(
    (shape("c OPERATOR(pg_catalog.=) 'x'") as { condition: { _tag: string } }).condition._tag,
    "OpaqueCondition",
  );
});

test("a value of a new operator is Opaque over the columns it reads", () => {
  for (const expression of ["c ~ 'x'", "c SIMILAR TO 'x'", "j @> '{}'", "c ^@ 'x'"]) {
    assert.equal(valueOf(expression)._tag, "Opaque", expression);
  }
  assert.deepEqual(valueOf("c ~ 'x'"), { _tag: "Opaque", reads: reads("c") });
  assert.notEqual(flow("UPDATE t SET c = c || d").assignments[0]!.value._tag, "Opaque");
  assert.equal(
    flow("UPDATE t SET c = c OPERATOR(pg_catalog.||) d").assignments[0]!.value._tag,
    "Opaque",
  );
});

test("a regex condition never proves a fit", () => {
  // `c` may be NULL and `d` may not: only a condition that excludes NULL could prove the write.
  const fits = (where: string) =>
    verdict(flow(`UPDATE t SET d = CASE WHEN ${where} THEN c ELSE 'b' END`), "d");
  assert.equal(fits("c ~ 'x'"), "MayNotFit");
  assert.equal(fits("c SIMILAR TO 'x%'"), "MayNotFit");
  assert.equal(fits("c !~* 'x'"), "MayNotFit");
  // The condition does not disturb a value that fits without it.
  assert.equal(
    verdict(flow("UPDATE t SET d = CASE WHEN c ~ 'x' THEN 'a' ELSE 'b' END"), "d"),
    "Fits",
  );
  const update = flow("UPDATE t SET d = c WHERE c ~ 'x'");
  assert.deepEqual(update.rows.shape, {
    _tag: "Filtered",
    condition: { _tag: "OpaqueCondition", reads: reads("c") },
  });
  assert.equal(verdict(update, "d"), "MayNotFit");
});

test("a subquery, row or array comparison is an OpaqueCondition and never proves a fit", () => {
  for (const where of [
    "c LIKE ANY (ARRAY['a%'])",
    "c ~ ALL (ARRAY['a'])",
    "n OPERATOR(pg_catalog.=) ANY (ia)",
    "n = ANY (ia)",
    "n IN (SELECT id FROM t)",
    "n <> ALL (SELECT id FROM t)",
    "(n, id) = (1, 2)",
    "ROW(n, id) < ROW(1, 2)",
    "(n, id) IN (SELECT n, id FROM t)",
    "(n, id) IS NULL",
    "(n, id) IS NOT NULL",
    "(n, id) IS DISTINCT FROM (1, 2)",
  ]) {
    const found = shape(where);
    assert.equal(found._tag, "Filtered", where);
    assert.equal(
      (found as { condition: { _tag: string } }).condition._tag,
      "OpaqueCondition",
      where,
    );
  }
  // `c` may be NULL and `d` may not: only a condition that excludes NULL could prove the write.
  const fits = (where: string) =>
    verdict(flow(`UPDATE t SET d = CASE WHEN ${where} THEN c ELSE 'b' END`), "d");
  assert.equal(fits("c = ANY (ARRAY['a'])"), "MayNotFit");
  assert.equal(fits("c IN (SELECT d FROM t)"), "MayNotFit");
  assert.equal(fits("(c, d) = ('a', 'b')"), "MayNotFit");
  assert.equal(fits("(c, d) IS NOT NULL"), "MayNotFit");
});
