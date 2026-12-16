// `JSON_TABLE` in FROM (ADR 0057 Decision 9.1, PGE-07-2): every form is accepted by PostgreSQL and by
// the parser, and where PostgreSQL refuses a form the replay refuses it with the engine's message.
// Column names and types are in `query-result-cases.ts`. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { acceptedRun, refusedRun } from "./special-syntax.ts";

const setup = `CREATE TABLE s (i integer, t text, j jsonb, js json, bs bytea, d date);`;

/** The FROM clauses the engine runs, each the select list `*` of a view. */
const forms: readonly string[] = [
  "JSON_TABLE(jsonb '[1, 2]', '$[*]' COLUMNS (v int PATH '$'))",
  "JSON_TABLE('[1, 2]', '$[*]' COLUMNS (v int))",
  "JSON_TABLE(NULL, '$' COLUMNS (v int))",
  "JSON_TABLE(jsonb '1', '$' AS p COLUMNS (v int)) AS jt",
  "JSON_TABLE(jsonb '1', '$' COLUMNS (v int)) jt (w)",
  "s, JSON_TABLE(j, '$' COLUMNS (v int)) AS jt",
  "s, LATERAL JSON_TABLE(js, '$' COLUMNS (v int))",
  "s JOIN JSON_TABLE(j, '$' COLUMNS (v int)) AS jt ON true",
  "s LEFT JOIN LATERAL JSON_TABLE(j, '$' COLUMNS (v int)) AS jt ON jt.v = s.i",
  "s, JSON_TABLE(t FORMAT JSON, '$' COLUMNS (v int))",
  "s, JSON_TABLE(bs FORMAT JSON ENCODING UTF8, '$' COLUMNS (v int))",
  "s, JSON_TABLE(j, '$' PASSING i AS x, t FORMAT JSON AS y, d AS select COLUMNS (v int))",
  "s, JSON_TABLE(j, '$' PASSING 1 AS x, 2 AS x COLUMNS (v int))",
  "JSON_TABLE(jsonb '1', '$' COLUMNS (o FOR ORDINALITY, a int PATH '$.a', b text, c bool EXISTS PATH '$.c', d2 int EXISTS))",
  "JSON_TABLE(jsonb '1', '$' COLUMNS (a text PATH '$' WITH WRAPPER, b int PATH '$' WITH CONDITIONAL ARRAY WRAPPER, c text PATH '$' WITHOUT WRAPPER OMIT QUOTES))",
  "JSON_TABLE(jsonb '1', '$' COLUMNS (a text FORMAT JSON PATH '$' WITH UNCONDITIONAL WRAPPER KEEP QUOTES ON SCALAR STRING, b jsonb PATH '$' OMIT QUOTES, c json))",
  "JSON_TABLE(jsonb '1', '$' COLUMNS (a bytea FORMAT JSON ENCODING UTF8 PATH '$', b bytea FORMAT JSON, c bytea))",
  "JSON_TABLE(jsonb '1', '$' COLUMNS (a int PATH '$' NULL ON EMPTY ERROR ON ERROR, b int DEFAULT 1 + 1 ON EMPTY, c int DEFAULT 1 ON ERROR))",
  "JSON_TABLE(jsonb '1', '$' COLUMNS (a text FORMAT JSON PATH '$' EMPTY ARRAY ON EMPTY EMPTY OBJECT ON ERROR, b jsonb PATH '$' EMPTY OBJECT ON ERROR, c text FORMAT JSON EMPTY ON EMPTY))",
  "JSON_TABLE(jsonb '1', '$' COLUMNS (a int EXISTS PATH '$' ERROR ON ERROR, b int EXISTS FALSE ON ERROR, c bool EXISTS TRUE ON ERROR, d2 bool EXISTS UNKNOWN ON ERROR, e text EXISTS))",
  "JSON_TABLE(jsonb '1', '$' COLUMNS (a int, NESTED PATH '$.x' COLUMNS (b int, c FOR ORDINALITY), d int, NESTED '$.y' AS np COLUMNS (e int, NESTED '$.z' COLUMNS (f int))))",
  "JSON_TABLE(jsonb '1', '$' COLUMNS (a int) ERROR ON ERROR)",
  "JSON_TABLE(jsonb '1', '$' COLUMNS (a int) EMPTY ON ERROR)",
  "JSON_TABLE(jsonb '1', '$' COLUMNS (a int) EMPTY ARRAY ON ERROR)",
  "JSON_TABLE(jsonb '1', '$' AS p PASSING 1 AS x COLUMNS (a int) EMPTY ARRAY ON ERROR) AS jt",
  "JSON_TABLE(jsonb '1', '$' COLUMNS (a timestamp WITH TIME ZONE PATH '$', b character varying(3), c numeric(5, 2), d int[], e interval))",
  "JSON_TABLE(jsonb '1', '$' COLUMNS (nested int, path text, columns text))",
];

const accepted: readonly string[] = forms.map(
  (from, at) => `CREATE VIEW v${at} AS SELECT * FROM ${from}`,
);

const refusedInView = (
  from: string,
  code: string,
  message: string,
): readonly [sql: string, code: string, message: string] => [
  `CREATE VIEW v AS SELECT * FROM ${from}`,
  code,
  message,
];

const table = (columns: string, tail = ""): string =>
  `JSON_TABLE(jsonb '1', '$' COLUMNS (${columns})${tail})`;

/** Forms the engine refuses: the statement, its SQLSTATE and its message. */
const refused: readonly (readonly [sql: string, code: string, message: string])[] = [
  refusedInView(table("a int", " NULL ON ERROR"), "42601", "invalid ON ERROR behavior"),
  refusedInView(table("a int", " DEFAULT 1 ON ERROR"), "42601", "invalid ON ERROR behavior"),
  refusedInView(table("a int", " EMPTY OBJECT ON ERROR"), "42601", "invalid ON ERROR behavior"),
  refusedInView(
    "JSON_TABLE(jsonb '1', 1 COLUMNS (a int))",
    "0A000",
    "only string constants are supported in JSON_TABLE path specification",
  ),
  refusedInView(
    "s, JSON_TABLE(jsonb '1', s.t COLUMNS (a int))",
    "0A000",
    "only string constants are supported in JSON_TABLE path specification",
  ),
  refusedInView(
    "JSON_TABLE(jsonb '1', '$'::jsonpath COLUMNS (a int))",
    "0A000",
    "only string constants are supported in JSON_TABLE path specification",
  ),
  refusedInView(
    table("a int PATH 'x', a int"),
    "42712",
    "duplicate JSON_TABLE column or path name: a",
  ),
  refusedInView(
    table("a int, NESTED '$' COLUMNS (a int)"),
    "42712",
    "duplicate JSON_TABLE column or path name: a",
  ),
  refusedInView(
    "JSON_TABLE(jsonb '1', '$' AS p COLUMNS (a int, NESTED '$' AS p COLUMNS (b int)))",
    "42712",
    "duplicate JSON_TABLE column or path name: p",
  ),
  refusedInView(
    "JSON_TABLE(jsonb '1', '$' AS a COLUMNS (a int))",
    "42712",
    "duplicate JSON_TABLE column or path name: a",
  ),
  refusedInView(
    table("a int EXISTS NULL ON ERROR"),
    "42601",
    'invalid ON ERROR behavior for column "a"',
  ),
  refusedInView(
    table("a int EXISTS EMPTY ON ERROR"),
    "42601",
    'invalid ON ERROR behavior for column "a"',
  ),
  refusedInView(
    table("a int PATH '$' TRUE ON ERROR"),
    "42601",
    'invalid ON ERROR behavior for column "a"',
  ),
  refusedInView(
    table("a text PATH '$' EMPTY ARRAY ON EMPTY"),
    "42601",
    'invalid ON EMPTY behavior for column "a"',
  ),
  refusedInView(
    table("a int PATH '$' TRUE ON EMPTY"),
    "42601",
    'invalid ON EMPTY behavior for column "a"',
  ),
  refusedInView(
    table("a text PATH '$' EMPTY OBJECT ON ERROR"),
    "42601",
    'invalid ON ERROR behavior for column "a"',
  ),
  refusedInView(
    table("a int PATH '$' DEFAULT 1 ON EMPTY EMPTY ON ERROR"),
    "42601",
    'invalid ON ERROR behavior for column "a"',
  ),
  refusedInView(
    table("a int PATH '$' WITH WRAPPER OMIT QUOTES"),
    "42601",
    "SQL/JSON QUOTES behavior must not be specified when WITH WRAPPER is used",
  ),
  refusedInView(
    table("a int FORMAT JSON PATH '$'"),
    "0A000",
    "cannot use JSON format with non-string output types",
  ),
  refusedInView(
    table("a int[] FORMAT JSON"),
    "0A000",
    "cannot use JSON format with non-string output types",
  ),
  refusedInView(
    table("a text FORMAT JSON ENCODING UTF8"),
    "0A000",
    "cannot set JSON encoding for non-bytea output types",
  ),
  refusedInView(table("a bytea FORMAT JSON ENCODING UTF16"), "0A000", "unsupported JSON encoding"),
  refusedInView(
    "s, JSON_TABLE(jsonb '1', '$' COLUMNS (a int PATH '$' DEFAULT i ON EMPTY))",
    "42804",
    "can only specify a constant, non-aggregate function, or operator expression for DEFAULT",
  ),
  refusedInView(
    table("a int PATH '$' DEFAULT coalesce(1, 2) ON EMPTY"),
    "42804",
    "can only specify a constant, non-aggregate function, or operator expression for DEFAULT",
  ),
  refusedInView(
    table("a int PATH '$' DEFAULT sum(1) ON EMPTY"),
    "42803",
    "aggregate functions are not allowed in functions in FROM",
  ),
  refusedInView(
    table("a jsonb PATH '$' DEFAULT 1 ON ERROR"),
    "42846",
    "cannot cast behavior expression of type integer to jsonb",
  ),
  refusedInView(
    table("a int PATH '$' DEFAULT now() ON EMPTY"),
    "42846",
    "cannot cast behavior expression of type timestamp with time zone to integer",
  ),
  refusedInView(
    table("a int[] PATH '$' DEFAULT 1 ON ERROR"),
    "42846",
    "cannot cast behavior expression of type integer to integer[]",
  ),
  refusedInView(
    "s, JSON_TABLE(i, '$' COLUMNS (a int))",
    "42846",
    "cannot cast type integer to jsonb",
  ),
  refusedInView(
    "s, JSON_TABLE(i FORMAT JSON, '$' COLUMNS (a int))",
    "42846",
    "cannot cast type integer to jsonb",
  ),
  refusedInView(
    "s, JSON_TABLE(bs, '$' COLUMNS (a int))",
    "42846",
    "cannot cast type bytea to jsonb",
  ),
  refusedInView(
    "s, JSON_TABLE(t FORMAT JSON ENCODING UTF8, '$' COLUMNS (a int))",
    "42804",
    "JSON ENCODING clause is only allowed for bytea input type",
  ),
  refusedInView(
    "s, JSON_TABLE(j, '$' PASSING t FORMAT JSON ENCODING UTF8 AS x COLUMNS (a int))",
    "42804",
    "JSON ENCODING clause is only allowed for bytea input type",
  ),
  refusedInView(
    "s, JSON_TABLE(j, '$[*]' COLUMNS (a int)) AS jt (x, y)",
    "42P10",
    "JSON_TABLE function has 1 columns available but 2 columns specified",
  ),
  refusedInView(
    `${table("a text EXISTS")}, ${table("b text EXISTS")}`,
    "42712",
    'table name "json_table" specified more than once',
  ),
  [
    `CREATE VIEW v AS SELECT * FROM ${table("a text EXISTS")} AS jt FOR UPDATE OF jt`,
    "0A000",
    "FOR UPDATE cannot be applied to a table function",
  ],
];

export const jsonTableTests = (native: Native, server: NativeServer): void => {
  native("JSON_TABLE forms run on PostgreSQL and replay", () =>
    server.withDatabase(async (client) => {
      assert.deepEqual(await acceptedRun(client, setup, accepted), []);
    }),
  );

  native("JSON_TABLE forms are refused as PostgreSQL refuses them", () =>
    server.withDatabase(async (client) => {
      assert.deepEqual(await refusedRun(client, setup, refused), []);
    }),
  );
};
