// SQL/JSON constructors, predicate and query functions (ADR 0057 Decision 9.2, PGE-07-1): every
// form is accepted by PostgreSQL and by the parser, and where PostgreSQL refuses a form the replay
// refuses it with the engine's message. Their result types are in `query-result-cases.ts`.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { acceptedRun, refusedRun } from "./special-syntax.ts";

const setup = `CREATE TABLE s (
  i integer, k integer, t text, js json, j jsonb, bs bytea, v varchar(5), d date, ia integer[]
);`;

/** The select lists the engine runs, each a view whose columns are named `c0`, `c1`, …. */
const lists: readonly (readonly string[])[] = [
  [
    "json_object('a' VALUE i, 'b': t)",
    "json_object()",
    "json_object(RETURNING jsonb)",
    "json_object('a' VALUE (SELECT 1))",
    "json_object((t || 'x') VALUE i)",
    "json_object(t : i)",
    "json_object(NULL VALUE i)",
  ],
  [
    "json_object('a' VALUE t FORMAT JSON RETURNING text)",
    "json_object('a' VALUE bs FORMAT JSON ENCODING UTF8)",
    "json_object('a' VALUE bs FORMAT JSON ENCODING UTF16)",
    "json_object('a' VALUE i RETURNING bytea FORMAT JSON ENCODING UTF8)",
    "json_object('a' VALUE i RETURNING json FORMAT JSON)",
    "json_object(RETURNING jsonb FORMAT JSON)",
  ],
  [
    "json_object('a' VALUE i NULL ON NULL WITH UNIQUE KEYS RETURNING jsonb)",
    "json_object('a' VALUE i ABSENT ON NULL WITHOUT UNIQUE KEYS)",
    "json_object('a' VALUE i WITH UNIQUE)",
    "json_object('a' VALUE i RETURNING varchar(3))",
  ],
  ["json_object('{a,1,b,2}')", "json_object('{a,b}', '{1,2}')", "\"json_object\"('{a,b}')"],
  [
    "json_array(i, t)",
    "json_array()",
    "json_array(RETURNING jsonb)",
    "json_array(i RETURNING varchar(3))",
    "json_array(i, k ABSENT ON NULL RETURNING jsonb)",
    "json_array(NULL NULL ON NULL)",
    "json_array(js FORMAT JSON)",
    "json_array(1, 'a', true, null, 1.5, ARRAY[1])",
  ],
  [
    "json_array(SELECT i FROM s)",
    "json_array(SELECT t FROM s FORMAT JSON RETURNING jsonb)",
    "json_array(SELECT i FROM s ORDER BY k LIMIT 1 RETURNING jsonb)",
    "json_array(VALUES (1))",
    "json_array((SELECT i FROM s))",
    "json_array(SELECT i FROM s WHERE s.i = i)",
    "json_array(SELECT i FROM s UNION SELECT k FROM s)",
    "json_array(SELECT i FROM s RETURNING bytea FORMAT JSON ENCODING UTF8)",
  ],
  [
    "json_objectagg(t VALUE i)",
    "json_objectagg(t : i ABSENT ON NULL WITH UNIQUE)",
    "json_objectagg(t VALUE i RETURNING jsonb)",
    "json_objectagg((t || 'a') VALUE i)",
    "json_objectagg(t || 'a' : i)",
  ],
  ["json_objectagg(t VALUE i) FILTER (WHERE i > 0) OVER ()", "json_arrayagg(i) OVER (ORDER BY k)"],
  [
    "json_arrayagg(i)",
    "json_arrayagg(i ORDER BY k)",
    "json_arrayagg(i ORDER BY k NULLS FIRST ABSENT ON NULL RETURNING text)",
    "json_arrayagg(i ORDER BY k USING <)",
    "json_arrayagg(i) FILTER (WHERE i > 0)",
    "json_object('a' VALUE json_arrayagg(i))",
  ],
  ["json_arrayagg(i) FILTER (WHERE i > 0) OVER (PARTITION BY k)"],
  [
    "json(t)",
    "json(t FORMAT JSON)",
    "json(bs FORMAT JSON ENCODING UTF8)",
    "json(t WITH UNIQUE KEYS)",
    "json(t WITHOUT UNIQUE)",
    "json(js)",
    "json(j)",
    "json(bs)",
    "json(NULL)",
    "json_scalar(i)",
    "json_scalar(ia)",
    "json_scalar(js)",
    "json_scalar(NULL)",
  ],
  [
    "json_serialize(js)",
    "json_serialize(t FORMAT JSON)",
    "json_serialize(bs FORMAT JSON ENCODING UTF8)",
    "json_serialize(js RETURNING bytea)",
    "json_serialize(js RETURNING varchar(4))",
    "json_serialize(js RETURNING char(3))",
    "json_serialize(js RETURNING text FORMAT JSON)",
    "json_serialize(j)",
    "json_serialize('{}')",
  ],
  [
    "t IS JSON",
    "t IS NOT JSON",
    "t IS JSON VALUE",
    "t IS JSON ARRAY",
    "t IS JSON OBJECT",
    "t IS JSON SCALAR",
    "t IS JSON WITH UNIQUE KEYS",
    "t IS JSON WITHOUT UNIQUE",
    "t IS NOT JSON OBJECT WITH UNIQUE KEYS",
    "js IS JSON",
    "j IS JSON ARRAY",
    "bs IS JSON",
    "v IS JSON",
    "'x' IS JSON",
    "NULL IS JSON",
    "NOT t IS JSON",
    "t IS JSON = true",
    "t IS JSON IS TRUE",
  ],
  [
    "json_exists(j, '$.a')",
    "json_exists(js, '$.a' PASSING 1 AS x)",
    "json_exists(j, '$.a' TRUE ON ERROR)",
    "json_exists(j, '$.a' FALSE ON ERROR)",
    "json_exists(j, '$.a' UNKNOWN ON ERROR)",
    "json_exists(j, '$.a' ERROR ON ERROR)",
    "json_exists(t, '$.a')",
    "json_exists(NULL, '$')",
    "json_exists(j, t)",
    "json_exists(j, '$.a' PASSING i AS x, t AS y, d AS z)",
    "json_exists(j FORMAT JSON, '$.a')",
    "json_exists(t FORMAT JSON, '$.a' PASSING i FORMAT JSON AS x)",
  ],
  [
    "json_value(j, '$.a')",
    "json_value(j, '$.a' RETURNING int)",
    "json_value(j, '$.a' RETURNING varchar(3))",
    "json_value(j, '$.a' RETURNING numeric(5, 1))",
    "json_value(j, '$.a' RETURNING int[])",
    "json_value(j, '$.a' DEFAULT 'x' ON EMPTY)",
    "json_value(j, '$.a' RETURNING int DEFAULT 1 ON ERROR)",
    "json_value(j, '$.a' NULL ON EMPTY ERROR ON ERROR)",
    "json_value(j, '$.a' PASSING 1 AS x, 2 AS y RETURNING int)",
    "json_value(j, '$.a' PASSING 1 AS select)",
    "json_value(j, '$.a' DEFAULT 1 + 1 ON ERROR)",
    "json_value(j, '$.a' RETURNING int DEFAULT '1'::int ON EMPTY)",
    "json_value(j, '$.a' RETURNING int DEFAULT -1 ON EMPTY)",
    "json_value(j, '$.a' RETURNING int DEFAULT abs(-1) ON EMPTY)",
    "json_value(j, '$.a' RETURNING bigint DEFAULT 1::bigint ON EMPTY)",
    "json_value(j, '$.a' DEFAULT now()::text ON EMPTY)",
    "json_value(j, '$.a' DEFAULT '{1}'::int[]::bigint[] ON EMPTY)",
    "json_value(j, '$.a' RETURNING int DEFAULT coalesce(1, 2)::int8 ON EMPTY)",
  ],
  [
    "json_query(j, '$.a')",
    "json_query(j, '$.a' RETURNING text)",
    "json_query(j, '$.a' RETURNING json FORMAT JSON)",
    "json_query(j, '$.a' RETURNING bytea FORMAT JSON ENCODING UTF8)",
    "json_query(j, '$.a' RETURNING int)",
    "json_query(j, '$.a' RETURNING int[] WITH WRAPPER)",
    "json_query(j, '$.a' WITH WRAPPER KEEP QUOTES)",
    "json_query(j, '$.a' WITH CONDITIONAL WRAPPER)",
    "json_query(j, '$.a' WITHOUT ARRAY WRAPPER OMIT QUOTES ON SCALAR STRING)",
    "json_query(j, '$.a' WITH UNCONDITIONAL ARRAY WRAPPER KEEP QUOTES)",
    "json_query(j, '$.a' EMPTY ON EMPTY)",
    "json_query(j, '$.a' EMPTY ARRAY ON EMPTY EMPTY OBJECT ON ERROR)",
    "json_query(j, '$.a' DEFAULT '[]' ON EMPTY DEFAULT '{}' ON ERROR)",
    "json_query(j, '$.a' NULL ON EMPTY ERROR ON ERROR)",
    "json_query(j, '$.a' PASSING j AS x, t FORMAT JSON AS y)",
    "json_query(j, '$.a' RETURNING text KEEP QUOTES ON SCALAR STRING ERROR ON EMPTY)",
  ],
  [
    "json_value(j, '$.a') = 'x'",
    "json_exists(j, '$') AND true",
    "json_scalar(1)::text",
    "(json_array(1 RETURNING jsonb))[0]",
    "json_array(1) -> 0",
  ],
];

const accepted: readonly string[] = lists.map(
  (list, at) =>
    `CREATE VIEW v${at} AS SELECT ${list.map((item, column) => `${item} AS c${column}`).join(", ")} FROM s`,
);

const refusedInView = (
  list: string,
  code: string,
  message: string,
): readonly [sql: string, code: string, message: string] => [
  `CREATE VIEW v AS SELECT ${list} FROM s`,
  code,
  message,
];

/** Forms the engine refuses: the statement, its SQLSTATE and its message. */
const refused: readonly (readonly [sql: string, code: string, message: string])[] = [
  refusedInView(
    "json_object('a' VALUE i RETURNING int)",
    "42846",
    "cannot cast type json to integer",
  ),
  refusedInView(
    "json_object('a' VALUE t FORMAT JSON ENCODING UTF8)",
    "42804",
    "JSON ENCODING clause is only allowed for bytea input type",
  ),
  refusedInView(
    "json_object('a' VALUE t FORMAT JSON ENCODING utf9)",
    "22023",
    "unrecognized JSON encoding: utf9",
  ),
  refusedInView(
    "json_object('a' VALUE i RETURNING text FORMAT JSON ENCODING UTF8)",
    "0A000",
    "cannot set JSON encoding for non-bytea output types",
  ),
  refusedInView(
    "json_object('a' VALUE i RETURNING bytea FORMAT JSON ENCODING UTF16)",
    "0A000",
    "unsupported JSON encoding",
  ),
  refusedInView(
    "json_object('a' VALUE i FORMAT JSON)",
    "42804",
    "cannot use non-string types with explicit FORMAT JSON clause",
  ),
  refusedInView(
    "json_array(i FORMAT JSON)",
    "42804",
    "cannot use non-string types with explicit FORMAT JSON clause",
  ),
  refusedInView("json_array(SELECT i, k FROM s)", "42601", "subquery must return only one column"),
  refusedInView(
    "json_array(SELECT i FROM s FORMAT JSON)",
    "42804",
    "cannot use non-string types with explicit FORMAT JSON clause",
  ),
  refusedInView("json(i)", "42846", "cannot cast type integer to json"),
  refusedInView(
    "json_serialize(i)",
    "42804",
    "cannot use non-string types with implicit FORMAT JSON clause",
  ),
  refusedInView(
    "json_serialize(js RETURNING int)",
    "42804",
    "cannot use type integer in RETURNING clause of JSON_SERIALIZE()",
  ),
  refusedInView(
    "json_serialize(js RETURNING jsonb)",
    "42804",
    "cannot use type jsonb in RETURNING clause of JSON_SERIALIZE()",
  ),
  refusedInView("i IS JSON", "42804", "cannot use type integer in IS JSON predicate"),
  refusedInView("d IS JSON", "42804", "cannot use type date in IS JSON predicate"),
  refusedInView("json_exists(j, '$.a' NULL ON ERROR)", "42601", "invalid ON ERROR behavior"),
  refusedInView("json_exists(i, '$.a')", "42846", "cannot cast type integer to jsonb"),
  refusedInView(
    "json_exists(j, i)",
    "42804",
    "JSON path expression must be of type jsonpath, not of type integer",
  ),
  refusedInView("json_value(j, '$.a' EMPTY ON EMPTY)", "42601", "invalid ON EMPTY behavior"),
  refusedInView("json_value(j, '$.a' TRUE ON ERROR)", "42601", "invalid ON ERROR behavior"),
  refusedInView(
    "json_value(j, '$.a' DEFAULT i ON EMPTY)",
    "42804",
    "can only specify a constant, non-aggregate function, or operator expression for DEFAULT",
  ),
  refusedInView(
    "json_value(j, '$.a' DEFAULT count(*) ON EMPTY)",
    "42804",
    "can only specify a constant, non-aggregate function, or operator expression for DEFAULT",
  ),
  refusedInView(
    "json_query(j, '$.a' DEFAULT sum(1) ON ERROR)",
    "42804",
    "can only specify a constant, non-aggregate function, or operator expression for DEFAULT",
  ),
  refusedInView(
    "json_value(j, '$.a' DEFAULT coalesce(1, 2) ON EMPTY)",
    "42804",
    "can only specify a constant, non-aggregate function, or operator expression for DEFAULT",
  ),
  refusedInView(
    "json_value(j, '$.a' DEFAULT 1 + i ON EMPTY)",
    "42804",
    "DEFAULT expression must not contain column references",
  ),
  refusedInView(
    "json_value(j, '$.a' DEFAULT CASE WHEN true THEN 1 END ON EMPTY)",
    "42804",
    "can only specify a constant, non-aggregate function, or operator expression for DEFAULT",
  ),
  refusedInView(
    "json_value(j, '$.a' DEFAULT ARRAY[1] ON EMPTY)",
    "42804",
    "can only specify a constant, non-aggregate function, or operator expression for DEFAULT",
  ),
  refusedInView(
    "json_value(j, '$.a' DEFAULT generate_series(1, 2) ON EMPTY)",
    "42804",
    "DEFAULT expression must not return a set",
  ),
  refusedInView(
    "json_value(j, '$.a' DEFAULT coalesce(1, 2)::text ON EMPTY)",
    "42804",
    "can only specify a constant, non-aggregate function, or operator expression for DEFAULT",
  ),
  refusedInView(
    "json_value(j, '$.a' DEFAULT ARRAY[1]::bigint[] ON EMPTY)",
    "42804",
    "can only specify a constant, non-aggregate function, or operator expression for DEFAULT",
  ),
  refusedInView(
    "json_value(j, '$.a' RETURNING int FORMAT JSON)",
    "42601",
    "cannot specify FORMAT JSON in RETURNING clause of JSON_VALUE()",
  ),
  refusedInView(
    "json_query(j, '$.a' RETURNING int FORMAT JSON)",
    "0A000",
    "cannot use JSON format with non-string output types",
  ),
  refusedInView(
    "json_query(j, '$.a' WITH WRAPPER OMIT QUOTES)",
    "42601",
    "SQL/JSON QUOTES behavior must not be specified when WITH WRAPPER is used",
  ),
  refusedInView("json_query(j, '$.a' TRUE ON ERROR)", "42601", "invalid ON ERROR behavior"),
  refusedInView(
    "json_query(j, '$.a' DEFAULT 1 ON ERROR)",
    "42846",
    "cannot cast behavior expression of type integer to jsonb",
  ),
  [
    "SELECT json_arrayagg(i) FROM s WHERE json_arrayagg(i) IS NOT NULL",
    "42803",
    "aggregate functions are not allowed in WHERE",
  ],
  [
    "SELECT json_objectagg(t VALUE i) FROM s GROUP BY json_objectagg(t VALUE i)",
    "42803",
    "aggregate functions are not allowed in GROUP BY",
  ],
  [
    "SELECT json_arrayagg(json_arrayagg(i)) FROM s",
    "42803",
    "aggregate function calls cannot be nested",
  ],
  [
    "SELECT json_arrayagg(i ORDER BY k) OVER () FROM s",
    "0A000",
    "aggregate ORDER BY is not implemented for window functions",
  ],
  refusedInView(
    "json_object(t, t)",
    "42883",
    "function pg_catalog.json_object(text, text) does not exist",
  ),
];

export const sqlJsonTests = (native: Native, server: NativeServer): void => {
  native("SQL/JSON forms run on PostgreSQL and replay", () =>
    server.withDatabase(async (client) => {
      assert.deepEqual(await acceptedRun(client, setup, accepted), []);
    }),
  );

  native("SQL/JSON forms are refused as PostgreSQL refuses them", () =>
    server.withDatabase(async (client) => {
      assert.deepEqual(await refusedRun(client, setup, refused), []);
    }),
  );
};
