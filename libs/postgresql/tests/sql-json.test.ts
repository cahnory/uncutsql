// The SQL/JSON constructors, predicate and query functions (ADR 0057 Decision 9.2, PGE-07-1): their
// typed nodes, canonical encoding, refusals and data flow. Typing against PostgreSQL is in
// `query-result-cases.ts` and `native/sql-json.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DataFlow, ValueExpression } from "@uncutsql/core";

import { expression } from "../src/index.ts";
import type { Expression } from "../src/index.ts";
import { lastFlow } from "./fit-verdict.ts";

const full = document(expression);
const decode = (source: string): Expression => Effect.runSync(full.decode(source));
const encode = (value: Expression): string => Effect.runSync(full.encode(value));

/** decode → encode gives `expected`, which reads back to the same AST. */
const roundTrip = (source: string, expected = source): Expression => {
  const value = decode(source);
  assert.equal(encode(value), expected, source);
  assert.deepEqual(decode(expected), value, source);
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, source);
  return value;
};

const refused = (source: string): string => {
  const result = Effect.runSync(Effect.result(full.decode(source)));
  assert.ok(Result.isFailure(result), `${source} should be rejected`);
  return result.failure.message;
};

const column = (name: string): Expression => ({ _tag: "ColumnReference", column: name });
const text = (value: string): Expression => ({ _tag: "StringLiteral", value });

test("JSON_OBJECT entries and clauses", () => {
  assert.deepEqual(roundTrip("json_object('a' VALUE i)", "JSON_OBJECT('a' VALUE i)"), {
    _tag: "JsonObjectCall",
    entries: [{ key: text("a"), value: { expression: column("i") } }],
  });
  // `:` is read as `VALUE`.
  assert.deepEqual(
    decode("JSON_OBJECT('a' : i, t || 'x' : k)"),
    decode("JSON_OBJECT('a' VALUE i, (t || 'x') VALUE k)"),
  );
  roundTrip("JSON_OBJECT()");
  roundTrip("JSON_OBJECT(RETURNING JSONB)");
  roundTrip("JSON_OBJECT('a' VALUE i NULL ON NULL WITH UNIQUE KEYS RETURNING JSONB)");
  roundTrip("JSON_OBJECT('a' VALUE i ABSENT ON NULL WITHOUT UNIQUE KEYS)");
  roundTrip(
    "JSON_OBJECT('a' VALUE i WITH UNIQUE KEYS)",
    "JSON_OBJECT('a' VALUE i WITH UNIQUE KEYS)",
  );
  roundTrip("json_object('a' VALUE i WITH UNIQUE)", "JSON_OBJECT('a' VALUE i WITH UNIQUE KEYS)");
  roundTrip("JSON_OBJECT('a' VALUE js FORMAT JSON, 'b' VALUE bs FORMAT JSON ENCODING UTF8)");
  roundTrip("JSON_OBJECT('a' VALUE i RETURNING BYTEA FORMAT JSON ENCODING UTF8)");
  roundTrip(
    "JSON_OBJECT('a' VALUE i RETURNING varchar(3))",
    "JSON_OBJECT('a' VALUE i RETURNING CHARACTER VARYING(3))",
  );
});

test("JSON_OBJECT of arguments is the function json_object", () => {
  assert.deepEqual(decode("json_object('{a,b}')"), {
    _tag: "FunctionCall",
    arguments: [text("{a,b}")],
    name: "json_object",
    schema: "pg_catalog",
  });
  roundTrip("json_object(a, b)", 'pg_catalog."json_object"(a, b)');
  assert.match(refused("json_object(VARIADIC a)"), /key/);
});

test("JSON_OBJECT refusals", () => {
  // A key before VALUE is a c_expr.
  assert.match(refused("JSON_OBJECT(t || 'x' VALUE i)"), /VALUE/);
  assert.match(refused("JSON_OBJECT(-i VALUE i)"), /VALUE/);
  roundTrip("JSON_OBJECT((t || 'x') VALUE i)");
  assert.match(refused("JSON_OBJECT('a' VALUE i RETURNING JSONB NULL ON NULL)"), /\)/);
  assert.match(refused("JSON_OBJECT('a' VALUE i, 'b')"), /VALUE/);
  assert.match(refused("JSON_OBJECT(NULL ON NULL)"), /./);
  assert.match(
    refused("JSON_OBJECT('a' VALUE i FORMAT JSON ENCODING utf9)"),
    /unrecognized JSON encoding: utf9/,
  );
});

test("JSON_ARRAY values and subquery", () => {
  roundTrip("JSON_ARRAY()");
  roundTrip("JSON_ARRAY(i, t, js FORMAT JSON)");
  roundTrip("JSON_ARRAY(i NULL ON NULL)");
  roundTrip("JSON_ARRAY(i, k ABSENT ON NULL RETURNING JSONB)");
  roundTrip("JSON_ARRAY(RETURNING TEXT FORMAT JSON)");
  const query = decode("json_array(SELECT k FROM s RETURNING JSONB)");
  assert.equal(query._tag, "JsonArraySubquery");
  assert.equal(encode(query), "JSON_ARRAY(SELECT k FROM s RETURNING JSONB)");
  roundTrip("JSON_ARRAY(SELECT 1 UNION ALL SELECT 2)");
  roundTrip("JSON_ARRAY(VALUES (1))");
  // A parenthesized query is one value.
  assert.equal(decode("JSON_ARRAY((SELECT 1))")._tag, "JsonArrayCall");
  assert.match(refused("JSON_ARRAY(SELECT 1 ABSENT ON NULL)"), /\)/);
  assert.match(refused("JSON_ARRAY(i WITH UNIQUE KEYS)"), /\)/);
  assert.match(refused("JSON_ARRAY(1, SELECT 2)"), /./);
});

test("JSON_OBJECTAGG and JSON_ARRAYAGG with the aggregate clauses", () => {
  roundTrip("JSON_OBJECTAGG(t VALUE i)");
  roundTrip("json_objectagg(t: i)", "JSON_OBJECTAGG(t VALUE i)");
  roundTrip("JSON_OBJECTAGG(t VALUE i ABSENT ON NULL WITH UNIQUE KEYS RETURNING JSONB)");
  roundTrip("JSON_OBJECTAGG(t VALUE i) FILTER (WHERE i > 0) OVER (PARTITION BY k)");
  roundTrip("JSON_OBJECTAGG(t VALUE i) OVER w");
  roundTrip("JSON_ARRAYAGG(i)");
  roundTrip("JSON_ARRAYAGG(i ORDER BY k DESC NULLS FIRST ABSENT ON NULL RETURNING JSONB)");
  roundTrip("JSON_ARRAYAGG(js FORMAT JSON) FILTER (WHERE i > 0)");
  assert.match(refused("JSON_ARRAYAGG(i ABSENT ON NULL ORDER BY k)"), /\)/);
  assert.match(refused("JSON_ARRAYAGG(DISTINCT i)"), /./);
  assert.match(refused("JSON_ARRAYAGG(i, k)"), /\)/);
  assert.match(refused("JSON_OBJECTAGG(t VALUE i ORDER BY k)"), /\)/);
  assert.match(
    refused("JSON_OBJECTAGG(t VALUE i NULL ON NULL WITH UNIQUE KEYS NULL ON NULL)"),
    /\)/,
  );
});

test("JSON, JSON_SCALAR and JSON_SERIALIZE", () => {
  roundTrip("JSON(t)");
  roundTrip("JSON(bs FORMAT JSON ENCODING UTF8 WITH UNIQUE KEYS)");
  roundTrip("json(t WITHOUT UNIQUE)", "JSON(t WITHOUT UNIQUE KEYS)");
  roundTrip("JSON_SCALAR(i)");
  roundTrip("JSON_SERIALIZE(js)");
  roundTrip("JSON_SERIALIZE(t FORMAT JSON RETURNING BYTEA FORMAT JSON ENCODING UTF8)");
  assert.match(refused("JSON_SCALAR(i FORMAT JSON)"), /\)/);
  assert.match(refused("JSON_SCALAR(t RETURNING JSONB)"), /\)/);
  assert.match(refused("JSON()"), /./);
  // `json` is still a column name and a type name.
  assert.deepEqual(roundTrip("json", '"json"'), column("json"));
  assert.equal(decode("json '{}'")._tag, "TypedLiteral");
});

test("IS JSON predicate", () => {
  assert.deepEqual(roundTrip("t IS JSON"), {
    _tag: "IsJsonExpression",
    expression: column("t"),
    negated: false,
  });
  roundTrip("t IS NOT JSON OBJECT WITH UNIQUE KEYS");
  roundTrip("t IS JSON VALUE WITHOUT UNIQUE KEYS");
  roundTrip("t IS JSON ARRAY");
  roundTrip("t IS JSON SCALAR");
  roundTrip("t IS JSON WITH UNIQUE", "t IS JSON WITH UNIQUE KEYS");
  roundTrip("NOT t IS JSON");
  roundTrip("t IS JSON OBJECT IS NOT NULL", "(t IS JSON OBJECT) IS NOT NULL");
  roundTrip("t IS JSON = true", "(t IS JSON) = TRUE");
  roundTrip("(a || b) IS JSON", "a || b IS JSON");
  assert.match(refused("t IS JSON VALUE VALUE"), /./);
  assert.match(refused("t IS NOT NOT JSON"), /./);
  assert.match(refused("t IS JSON WITH KEYS"), /./);
});

test("JSON_EXISTS, JSON_VALUE and JSON_QUERY with every clause", () => {
  roundTrip("JSON_EXISTS(j, '$.a')");
  roundTrip("JSON_EXISTS(j, 'strict $.a[*] ? (@ > $x)' PASSING 2 AS x, t FORMAT JSON AS y)");
  for (const behavior of ["TRUE", "FALSE", "UNKNOWN", "ERROR"]) {
    roundTrip(`JSON_EXISTS(j, '$.a' ${behavior} ON ERROR)`);
  }
  roundTrip("JSON_VALUE(j, '$.a')");
  roundTrip(
    "JSON_VALUE(j, '$[$off]' PASSING 1 AS off RETURNING int)",
    "JSON_VALUE(j, '$[$off]' PASSING 1 AS off RETURNING INTEGER)",
  );
  roundTrip("JSON_VALUE(j, '$.a' DEFAULT 'none' ON EMPTY)");
  roundTrip("JSON_VALUE(j, '$.a' RETURNING INTEGER NULL ON EMPTY DEFAULT 9 ON ERROR)");
  roundTrip("JSON_VALUE(j, '$.a' ERROR ON ERROR)");
  roundTrip("JSON_QUERY(j, '$.a')");
  roundTrip("JSON_QUERY(j, '$.a' RETURNING BYTEA FORMAT JSON ENCODING UTF8)");
  roundTrip("JSON_QUERY(j, '$.a' WITHOUT ARRAY WRAPPER)", "JSON_QUERY(j, '$.a' WITHOUT WRAPPER)");
  roundTrip("JSON_QUERY(j, '$.a' WITH WRAPPER)");
  roundTrip(
    "JSON_QUERY(j, '$.a' WITH CONDITIONAL ARRAY WRAPPER)",
    "JSON_QUERY(j, '$.a' WITH CONDITIONAL WRAPPER)",
  );
  roundTrip("JSON_QUERY(j, '$.a' WITH UNCONDITIONAL WRAPPER)");
  roundTrip(
    "JSON_QUERY(j, '$.a' KEEP QUOTES ON SCALAR STRING)",
    "JSON_QUERY(j, '$.a' KEEP QUOTES)",
  );
  roundTrip("JSON_QUERY(j, '$.a' OMIT QUOTES)");
  roundTrip("JSON_QUERY(j, '$.a' EMPTY ON EMPTY)", "JSON_QUERY(j, '$.a' EMPTY ARRAY ON EMPTY)");
  roundTrip("JSON_QUERY(j, '$.a' EMPTY OBJECT ON ERROR)");
  roundTrip("JSON_QUERY(j, '$.a' NULL ON EMPTY ERROR ON ERROR)");
  roundTrip("JSON_QUERY(j, '$.a' DEFAULT '[]' ON EMPTY DEFAULT '{}' ON ERROR)");
  roundTrip(
    "JSON_QUERY(j, '$.a' PASSING 1 AS x RETURNING TEXT WITH WRAPPER KEEP QUOTES EMPTY ON ERROR)",
    "JSON_QUERY(j, '$.a' PASSING 1 AS x RETURNING TEXT WITH WRAPPER KEEP QUOTES EMPTY ARRAY ON ERROR)",
  );
});

test("query function refusals are syntax errors as PostgreSQL's", () => {
  // Only JSON_VALUE and JSON_QUERY have ON EMPTY, and it comes before ON ERROR.
  assert.match(refused("JSON_EXISTS(j, '$' ERROR ON EMPTY)"), /ERROR/);
  assert.match(refused("JSON_VALUE(j, '$' NULL ON ERROR NULL ON EMPTY)"), /\)/);
  assert.match(refused("JSON_VALUE(j, '$' NULL ON EMPTY NULL ON EMPTY)"), /ERROR/);
  assert.match(refused("JSON_EXISTS(j, '$' RETURNING INT)"), /\)/);
  assert.match(refused("JSON_QUERY(j, '$' WITH WRAPPER WITH WRAPPER)"), /\)/);
  assert.match(refused("JSON_QUERY(j, '$' KEEP QUOTES KEEP QUOTES)"), /\)/);
  assert.match(refused("JSON_QUERY(j, '$' WITH WRAPPER PASSING 1 AS x)"), /\)/);
  assert.match(refused("JSON_QUERY(j)"), /,/);
  assert.match(refused("JSON_VALUE(j, '$' PASSING 1)"), /AS/);
  assert.match(refused("JSON_VALUE(j, '$' RETURNING INT PASSING 1 AS x)"), /\)/);
  assert.match(refused("JSON_QUERY(j, '$' RETURNING INT FORMAT JSON ENCODING utf9)"), /utf9/);
});

test("the nodes read where an expression is read", () => {
  roundTrip("JSON_VALUE(j, '$.a') = 'x' AND JSON_EXISTS(j, '$')");
  roundTrip("1 + JSON_VALUE(j, '$.a' RETURNING int)", "1 + JSON_VALUE(j, '$.a' RETURNING INTEGER)");
  roundTrip("(JSON_ARRAY(1 RETURNING JSONB))[1]");
  roundTrip("JSON_SCALAR(1)::text", "JSON_SCALAR(1)::TEXT");
});

// Data flow: a SQL/JSON value is opaque over its reads; a constructor of literals only is a
// literal without a domain, from which no fit is proven.
const structure = `CREATE TABLE t (id integer PRIMARY KEY, c text, d text NOT NULL, j jsonb, js json);`;
const flow = (sql: string): DataFlow => lastFlow(`${structure}${sql};`);
const valueOf = (written: string, column = "c"): ValueExpression =>
  flow(`UPDATE t SET ${column} = ${written}`).assignments[0]!.value;

test("a SQL/JSON call over columns assigns an opaque value over its reads", () => {
  for (const sql of [
    "json_object('a' VALUE d)::text",
    "json_array(d, 1)::text",
    "json_scalar(d)::text",
    "json_serialize(js)",
    "json_value(j, '$.a')",
    "json_query(j, '$.a' RETURNING text)",
    "json_exists(j, '$.a')::text",
    "(d IS JSON)::text",
    "json(d)::text",
  ]) {
    let found: ValueExpression = valueOf(sql);
    while (found._tag === "Convert") {
      found = found.value;
    }
    assert.equal(found._tag, "Opaque", sql);
  }
  assert.deepEqual(valueOf("json_value(j, '$.a')"), {
    _tag: "Opaque",
    reads: [{ column: "j", table: { name: "t", schema: "public" } }],
  });
});

test("an aggregate or a subquery is opaque over what it reads", () => {
  const found = valueOf("(SELECT json_arrayagg(d) FROM t)::text");
  let value: ValueExpression = found;
  while (value._tag === "Convert") {
    value = value.value;
  }
  assert.equal(value._tag, "Opaque");
});

test("a constructor of literals is a literal without a domain", () => {
  for (const sql of [
    "json_object('a' VALUE 1)",
    "json_array(1, 'a', true, NULL)",
    "json_scalar(1)",
    "json('{}')",
    "json_serialize('{}')",
  ]) {
    let found: ValueExpression = valueOf(sql);
    while (found._tag === "Convert") {
      found = found.value;
    }
    assert.equal(found._tag, "Literal", sql);
    assert.equal((found as { domain?: unknown }).domain, undefined, sql);
  }
  // A column in it, or a query function, is not a constant.
  assert.equal(valueOf("json_object('a' VALUE d)::text")._tag, "Convert");
});

test("IS JSON is an opaque condition over its reads", () => {
  const shape = flow("DELETE FROM t WHERE d IS JSON").rows.shape;
  assert.equal(shape._tag, "Filtered");
  assert.deepEqual((shape as Extract<typeof shape, { _tag: "Filtered" }>).condition, {
    _tag: "OpaqueCondition",
    reads: [{ column: "d", table: { name: "t", schema: "public" } }],
  });
});
