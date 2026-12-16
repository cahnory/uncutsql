// `JSON_TABLE` in FROM (ADR 0057 Decision 9.1, PGE-07-2): the typed node, its canonical encoding, the
// scope it opens, its refusals and its data flow. Typing against PostgreSQL is in
// `query-result-cases.ts` and `native/json-table.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DataFlow } from "@uncutsql/core";

import { dialect, query } from "../src/index.ts";
import type { JsonTable, Query, SelectCore } from "../src/index.ts";

const full = document(query);
const decode = (source: string): Query => Effect.runSync(full.decode(source));
const from = (source: string) => (decode(source).body as SelectCore).from as JsonTable;
const roundTrip = (source: string, expected = source) => {
  const printed = Effect.runSync(full.encode(decode(source)));
  assert.equal(printed, expected, source);
  assert.deepEqual(decode(printed), decode(source), source);
  assert.deepEqual(JSON.parse(JSON.stringify(decode(source))), decode(source), source);
};
const refused = (source: string): string => {
  const result = Effect.runSync(Effect.result(full.decode(source)));
  assert.ok(Result.isFailure(result), `${source} should be rejected`);
  return result.failure.message;
};

test("JSON_TABLE reads every column kind into a typed node", () => {
  const found = from(
    `SELECT * FROM LATERAL JSON_TABLE(j, '$[*]' AS p PASSING 1 AS x COLUMNS (
      o FOR ORDINALITY, a int PATH '$.a' NULL ON EMPTY ERROR ON ERROR, b text FORMAT JSON WITH ARRAY WRAPPER KEEP QUOTES ON SCALAR STRING,
      c bool EXISTS PATH '$.c' UNKNOWN ON ERROR, NESTED '$.n' AS q COLUMNS (d int))
      EMPTY ON ERROR) AS jt (w)`,
  );
  assert.equal(found._tag, "JsonTable");
  assert.equal(found.lateral, true);
  assert.equal(found.alias, "jt");
  assert.deepEqual(found.columnAliases, ["w"]);
  assert.equal(found.pathName, "p");
  assert.deepEqual(found.onError, { kind: "EMPTY ARRAY" });
  assert.equal(found.passing?.[0]?.name, "x");
  assert.deepEqual(
    found.columns.map((column) => column._tag),
    [
      "JsonTableOrdinalityColumn",
      "JsonTableValueColumn",
      "JsonTableValueColumn",
      "JsonTableExistsColumn",
      "JsonTableNestedPath",
    ],
  );
  const [, value, formatted, exists, nested] = found.columns;
  assert.deepEqual(value, {
    _tag: "JsonTableValueColumn",
    name: "a",
    onEmpty: { kind: "NULL" },
    onError: { kind: "ERROR" },
    path: "$.a",
    type: value && "type" in value ? value.type : undefined,
  });
  assert.deepEqual(
    formatted && "wrapper" in formatted && [formatted.format, formatted.wrapper, formatted.quotes],
    [{}, "WITH", "KEEP"],
  );
  assert.deepEqual(exists && "onError" in exists && exists.onError, { kind: "UNKNOWN" });
  assert.deepEqual(nested && "pathName" in nested && [nested.path, nested.pathName], ["$.n", "q"]);
});

test("JSON_TABLE encodes canonically", () => {
  roundTrip(`SELECT * FROM JSON_TABLE(j, '$' COLUMNS (a INTEGER PATH '$.a'))`);
  roundTrip(
    `SELECT * FROM JSON_TABLE(jsonb '[1]', '$[*]' AS p PASSING 1 AS x, t FORMAT JSON AS y COLUMNS (o FOR ORDINALITY, a INTEGER PATH '$.a' NULL ON EMPTY ERROR ON ERROR, b TEXT FORMAT JSON PATH '$.b' WITH CONDITIONAL WRAPPER OMIT QUOTES EMPTY OBJECT ON ERROR, c BOOLEAN EXISTS PATH '$.c' UNKNOWN ON ERROR, d INTEGER EXISTS, NESTED PATH '$.n' AS q COLUMNS (e INTEGER, NESTED PATH '$.m' COLUMNS (f TEXT))) EMPTY ARRAY ON ERROR) AS jt (w, v)`,
    `SELECT * FROM JSON_TABLE(JSONB '[1]', '$[*]' AS p PASSING 1 AS x, t FORMAT JSON AS y COLUMNS (o FOR ORDINALITY, a INTEGER PATH '$.a' NULL ON EMPTY ERROR ON ERROR, b TEXT FORMAT JSON PATH '$.b' WITH CONDITIONAL WRAPPER OMIT QUOTES EMPTY OBJECT ON ERROR, c BOOLEAN EXISTS PATH '$.c' UNKNOWN ON ERROR, d INTEGER EXISTS, NESTED PATH '$.n' AS q COLUMNS (e INTEGER, NESTED PATH '$.m' COLUMNS (f TEXT))) EMPTY ARRAY ON ERROR) AS jt (w, v)`,
  );
  // The noise words and the short forms are not kept.
  roundTrip(
    `SELECT * FROM JSON_TABLE(j, '$' COLUMNS (a int PATH '$' WITH ARRAY WRAPPER KEEP QUOTES ON SCALAR STRING, NESTED '$.x' COLUMNS (b int))) EMPTY ON ERROR`.replace(
      ") EMPTY ON ERROR",
      " EMPTY ON ERROR)",
    ),
    `SELECT * FROM JSON_TABLE(j, '$' COLUMNS (a INTEGER PATH '$' WITH WRAPPER KEEP QUOTES, NESTED PATH '$.x' COLUMNS (b INTEGER)) EMPTY ARRAY ON ERROR)`,
  );
  roundTrip(
    `SELECT * FROM t, LATERAL json_table(t.j, '$' COLUMNS (a int)) x`,
    `SELECT * FROM t, LATERAL JSON_TABLE(t.j, '$' COLUMNS (a INTEGER)) AS x`,
  );
  roundTrip(
    `SELECT * FROM t JOIN JSON_TABLE(t.j, '$' COLUMNS (a int)) ON TRUE`,
    `SELECT * FROM t JOIN JSON_TABLE(t.j, '$' COLUMNS (a INTEGER)) ON TRUE`,
  );
});

test("a column named like a word of the clause is a column", () => {
  const found = from(`SELECT * FROM JSON_TABLE(j, '$' COLUMNS (nested int, path text))`);
  assert.deepEqual(
    found.columns.map((column) => "name" in column && column.name),
    ["nested", "path"],
  );
});

test("JSON_TABLE syntax refusals are PostgreSQL's", () => {
  assert.match(refused(`SELECT * FROM JSON_TABLE(j, '$' COLUMNS ())`), /\)/);
  assert.match(refused(`SELECT * FROM JSON_TABLE(j, '$')`), /COLUMNS/);
  assert.match(refused(`SELECT * FROM JSON_TABLE(j, '$' COLUMNS (a int FOR ORDINALITY))`), /\)/);
  assert.match(refused(`SELECT * FROM JSON_TABLE(j, '$' COLUMNS (a int PATH x))`), /x/);
  assert.match(
    refused(`SELECT * FROM JSON_TABLE(j, '$' COLUMNS (a int EXISTS WITH WRAPPER))`),
    /WITH/,
  );
  assert.match(
    refused(
      `SELECT * FROM JSON_TABLE(j, '$' COLUMNS (a int PATH '$' NULL ON ERROR NULL ON EMPTY))`,
    ),
    /NULL/,
  );
  assert.match(
    refused(`SELECT * FROM JSON_TABLE(j, '$' COLUMNS (a int)) NULL ON ERROR`),
    /NULL|ON/,
  );
  assert.match(
    refused(`SELECT * FROM JSON_TABLE(j, '$' COLUMNS (a int) PASSING 1 AS x)`),
    /PASSING|\)/,
  );
  assert.match(
    refused(
      `SELECT * FROM JSON_TABLE(j, '$' COLUMNS (a int, NESTED PATH '$' COLUMNS (b int FOR ORDINALITY)))`,
    ),
    /\)/,
  );
  assert.match(refused(`SELECT * FROM JSON_TABLE(j, '$' PASSING 1 COLUMNS (a int))`), /AS/);
});

const schema = `CREATE TABLE t (a int PRIMARY KEY, b int, c text, j jsonb);
CREATE TABLE z (k int, n text);
`;

const diagnostics = (sql: string): string => {
  const parsed = Effect.runSync(Effect.result(dialect.parse(`${schema}${sql};`)));
  if (Result.isFailure(parsed)) {
    return String(parsed.failure);
  }
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(parsed.success)));
  return Result.isSuccess(result)
    ? ""
    : (result.failure as { diagnostics: readonly { message: string }[] }).diagnostics
        .map(({ message }) => message)
        .join("\n");
};

test("its columns are the ones of the COLUMNS clause, in the scope of the query", () => {
  const view = (select: string) => diagnostics(`CREATE VIEW v AS ${select}`);
  assert.equal(
    view(
      "SELECT jt.a, jt.b, jt.c FROM JSON_TABLE(jsonb '1', '$' COLUMNS (a int, NESTED '$.x' COLUMNS (b int), c text)) AS jt",
    ),
    "",
  );
  assert.equal(
    view("SELECT json_table.o FROM JSON_TABLE(jsonb '1', '$' COLUMNS (o FOR ORDINALITY))"),
    "",
  );
  assert.equal(
    view("SELECT x.a, y FROM t, JSON_TABLE(t.j, '$' COLUMNS (a int, w text)) AS x (a, y)"),
    "",
  );
  // Its document sees the items before it, as a function does.
  assert.equal(view("SELECT jt.a FROM t, JSON_TABLE(t.j, '$' COLUMNS (a int)) AS jt"), "");
  assert.match(
    view("SELECT * FROM JSON_TABLE(jsonb '1', '$' COLUMNS (a int)) AS jt (x, y)"),
    /JSON_TABLE function has 1 columns available but 2 columns specified/,
  );
  assert.match(
    view(
      "SELECT * FROM JSON_TABLE(jsonb '1', '$' COLUMNS (a int)), JSON_TABLE(jsonb '1', '$' COLUMNS (b int))",
    ),
    /table name "json_table" specified more than once/,
  );
});

test("JSON_TABLE is refused as PostgreSQL refuses it", () => {
  const view = (from_: string) => diagnostics(`CREATE VIEW v AS SELECT * FROM ${from_}`);
  assert.match(
    view("JSON_TABLE(jsonb '1', 'x' || 'y' COLUMNS (a int))"),
    /only string constants are supported in JSON_TABLE path specification/,
  );
  assert.match(
    view("JSON_TABLE(jsonb '1', '$' COLUMNS (a int, a text))"),
    /duplicate JSON_TABLE column or path name: a/,
  );
  assert.match(
    view("JSON_TABLE(jsonb '1', '$' AS a COLUMNS (a int))"),
    /duplicate JSON_TABLE column or path name: a/,
  );
  assert.match(
    view("JSON_TABLE(jsonb '1', '$' COLUMNS (a int) NULL ON ERROR)"),
    /invalid ON ERROR behavior/,
  );
  assert.match(
    view("JSON_TABLE(jsonb '1', '$' COLUMNS (a int PATH '$' TRUE ON EMPTY))"),
    /invalid ON EMPTY behavior for column "a"/,
  );
  assert.match(
    view("JSON_TABLE(jsonb '1', '$' COLUMNS (a int EXISTS NULL ON ERROR))"),
    /invalid ON ERROR behavior for column "a"/,
  );
  assert.match(
    view("JSON_TABLE(jsonb '1', '$' COLUMNS (a int FORMAT JSON))"),
    /cannot use JSON format with non-string output types/,
  );
  assert.match(
    view("JSON_TABLE(jsonb '1', '$' COLUMNS (a text PATH '$' WITH WRAPPER OMIT QUOTES))"),
    /QUOTES behavior must not be specified/,
  );
  assert.match(view("JSON_TABLE(1, '$' COLUMNS (a int))"), /cannot cast type integer to jsonb/);
  assert.match(
    view("JSON_TABLE(jsonb '1', '$' COLUMNS (a jsonb PATH '$' DEFAULT 1 ON ERROR))"),
    /cannot cast behavior expression of type integer to jsonb/,
  );
  assert.match(
    view("JSON_TABLE(jsonb '1', '$' COLUMNS (a int PATH '$' DEFAULT sum(1) ON EMPTY))"),
    /aggregate functions are not allowed in functions in FROM/,
  );
  assert.match(
    diagnostics(
      "CREATE VIEW v AS SELECT * FROM JSON_TABLE(jsonb '1', '$' COLUMNS (a text EXISTS)) AS jt FOR UPDATE OF jt",
    ),
    /FOR UPDATE cannot be applied to a table function/,
  );
  assert.equal(
    diagnostics(
      "CREATE VIEW v AS SELECT * FROM JSON_TABLE(jsonb '1', '$' COLUMNS (a text EXISTS)) FOR UPDATE",
    ),
    "",
  );
});

// Data flow: its rows are opaque and its values opaque over what the document reads.
const flow = (source: string): DataFlow => {
  const found = Effect.runSync(
    Effect.flatMap(dialect.parse(`${schema}${source};`), (ast) => dialect.toDataFlow!(ast)),
  ).at(-1) as DataFlow;
  assert.notEqual(found.reads, "every table", source);
  return found;
};

test("JSON_TABLE makes rows opaque over the reads of its document", () => {
  for (const source of [
    "SELECT * FROM JSON_TABLE(jsonb '1', '$' COLUMNS (a int))",
    "SELECT * FROM t, JSON_TABLE(t.j, '$' COLUMNS (a int)) AS jt",
    "INSERT INTO z (k) SELECT jt.a FROM JSON_TABLE(jsonb '1', '$' COLUMNS (a int)) AS jt",
    "INSERT INTO z (k) SELECT jt.a FROM t JOIN JSON_TABLE(t.j, '$' COLUMNS (a int)) AS jt ON true",
    "UPDATE z SET k = 1 FROM JSON_TABLE(jsonb '1', '$' COLUMNS (a int)) AS jt WHERE z.k = jt.a",
    "DELETE FROM z USING JSON_TABLE(jsonb '1', '$' COLUMNS (a int)) AS jt WHERE z.k = jt.a",
  ]) {
    assert.equal(flow(source).rows.shape._tag, "Opaque", source);
  }
  assert.deepEqual(flow("SELECT 1 FROM t, JSON_TABLE(t.j, '$' COLUMNS (a int)) AS jt").reads, [
    { column: "j", table: { name: "t", schema: "public" } },
  ]);
  const inserted = flow(
    "INSERT INTO z (k) SELECT jt.a FROM t, JSON_TABLE(t.j, '$' COLUMNS (a int)) AS jt",
  );
  assert.equal(inserted.assignments[0]?.value._tag, "Opaque");
});
