// Query result typing (ADR 0054 Decisions 6.2 and 6.3). Every typed case is also run on
// PostgreSQL by `tests/native/query-result-types.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  modelOf,
  queryResultCases,
  rejectedCases,
  resultLabels,
  structure,
  untypedCases,
} from "./fixtures/query-result-cases.ts";

const model = modelOf(structure);

test("each rule names and types the result columns as PostgreSQL does", () => {
  for (const { expected, rule, sql } of queryResultCases) {
    assert.deepEqual(resultLabels(sql, model), expected, `${rule}: ${sql}`);
  }
});

test("a column the dialect cannot type is untyped, and still named", () => {
  for (const { expected, rule, sql } of [...untypedCases, ...rejectedCases]) {
    assert.deepEqual(resultLabels(sql, model), expected, `${rule}: ${sql}`);
  }
});

test("the columns are not known for * over a USING join, a function or an unknown relation", () => {
  for (const sql of [
    "SELECT * FROM s JOIN u USING (a)",
    "SELECT * FROM generate_series(1, 2)",
    "SELECT * FROM missing",
  ]) {
    assert.equal(resultLabels(sql, model), undefined, sql);
  }
});

test("declared and extension functions give their result", () => {
  const extended = modelOf(`${structure}\nCREATE EXTENSION btree_gist;`);
  assert.deepEqual(
    resultLabels("SELECT int4_dist(1, 2) AS x1, float8_dist(1.5, 2.5) AS x2", extended),
    ["x1:integer", "x2:double precision"],
  );
  // Not declared: the function is unknown.
  assert.deepEqual(resultLabels("SELECT int4_dist(1, 2) AS x1", model), ["x1:untyped"]);
});

test("a declared function is a candidate beside the catalog's", () => {
  const shadowed = modelOf(
    `${structure}\nCREATE FUNCTION lower(integer) RETURNS integer LANGUAGE sql AS 'SELECT 1';`,
  );
  // The argument decides: the declared overload for an integer, the catalog's for a string.
  assert.deepEqual(resultLabels("SELECT lower(i) AS x, lower(t) AS y FROM s", shadowed), [
    "x:integer",
    "y:text",
  ]);
});
