// Top-level queries, `VALUES` and `TABLE` bodies (ADR 0054 Decision 3).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  completionCandidates,
  referenceAt,
  SchemaDiffError,
  statementQuestions,
} from "@uncutsql/core";
import type { DataFlow, DataStatementUse } from "@uncutsql/core";
import { dialect, languageService } from "@uncutsql/postgresql";

const structure = `CREATE TABLE t (id integer PRIMARY KEY, a integer, b text);
CREATE TABLE u (x integer, y text);
CREATE VIEW w AS SELECT a FROM t;
`;

const replay = (sql: string) => {
  const uses: DataStatementUse[] = [];
  const parsed = Effect.runSync(dialect.parse(`${structure}${sql}`));
  const result = Effect.runSync(
    Effect.result(
      dialect.toDatabaseSchema(parsed, "after", { onDataStatement: (use) => uses.push(use) }),
    ),
  );
  const flows =
    result._tag === "Success"
      ? Effect.runSync(dialect.toDataFlow!(parsed)).filter(
          (flow): flow is DataFlow => flow._tag === "DataFlow",
        )
      : [];
  return { flows, result, uses };
};

const failures = (sql: string) => {
  const { result } = replay(sql);
  return result._tag === "Failure" && result.failure instanceof SchemaDiffError
    ? result.failure.diagnostics.map(({ code, message }) => [code, message])
    : [];
};

const only = (sql: string) => {
  const { flows, result, uses } = replay(sql);
  assert.equal(result._tag, "Success", sql);
  assert.equal(flows.length, 1, sql);
  assert.equal(uses.length, 1, sql);
  return { flow: flows[0]!, use: uses[0]! };
};

const table = (name: string) => ({ name, schema: "public" });

test("a query reads and writes nothing, with one write-none flow", () => {
  const { flow, use } = only("SELECT a FROM t WHERE id = 1;");
  assert.equal(use.kind, "query");
  assert.equal(use.target, undefined);
  assert.deepEqual(use.overwrites, []);
  assert.deepEqual(use.writes, { columns: [], tables: [] });
  assert.deepEqual(use.reads, {
    columns: [
      { column: "a", table: table("t") },
      { column: "id", table: table("t") },
    ],
    tables: [table("t")],
  });
  assert.equal(flow.write, "none");
  assert.equal(flow.costs, undefined);
  assert.deepEqual(flow.assignments, []);
  assert.deepEqual(flow.sideWrites, []);
  assert.equal(flow.rows.shape._tag, "Filtered");
  assert.deepEqual(flow.rows.sources, [table("t")]);
});

test("row shapes follow the query rules", () => {
  for (const [sql, shape] of [
    ["SELECT 1;", "Total"],
    ["TABLE t;", "Total"],
    ["SELECT FROM t;", "Total"],
    ["VALUES (1), (2);", "Opaque"],
    ["TABLE t UNION TABLE t;", "Opaque"],
    ["TABLE w;", "Opaque"],
    ["SELECT * FROM t CROSS JOIN u;", "MayMultiply"],
  ] as const) {
    assert.equal(only(sql).flow.rows.shape._tag, shape, sql);
  }
});

test("TABLE and views report the columns and tables they read", () => {
  for (const sql of ["TABLE u;", "TABLE ONLY public.u;", "(TABLE u) ORDER BY x;"]) {
    const { use } = only(sql);
    assert.deepEqual(use.reads, {
      columns: [
        { column: "x", table: table("u") },
        { column: "y", table: table("u") },
      ],
      tables: [table("u")],
    });
  }
  const { use } = only("TABLE w;");
  assert.deepEqual(use.reads === "every table" ? [] : use.reads.tables, [table("w"), table("t")]);
});

test("names of a query are checked", () => {
  assert.deepEqual(failures("SELECT nope FROM t;"), [
    ["UndeclaredColumn", "SELECT: column nope is not declared"],
  ]);
  assert.deepEqual(failures("TABLE nope;"), [
    ["UndeclaredTable", "TABLE: relation public.nope is not declared by an earlier statement"],
  ]);
  assert.deepEqual(failures("TABLE t ORDER BY nope;"), [
    ["UndeclaredColumn", "TABLE: column nope is not declared"],
  ]);
  assert.deepEqual(failures("VALUES (1) ORDER BY column2;"), [
    ["UndeclaredColumn", "VALUES: column column2 is not declared"],
  ]);
  assert.deepEqual(failures("VALUES (1, 2) ORDER BY column2;"), []);
  assert.deepEqual(
    failures("WITH c AS (VALUES (1)) SELECT column1 FROM c;\nSELECT x FROM u WHERE FALSE;"),
    [],
  );
});

test("a query has no structural effect, in a schema or a migration", () => {
  const model = (sql: string) => {
    const { result } = replay(sql);
    assert.equal(result._tag, "Success", sql);
    return result._tag === "Success" ? result.success : undefined;
  };
  const queries = "SELECT * FROM t; VALUES (1); TABLE u; (SELECT 1);";
  assert.deepEqual(model(queries), model(""));
  assert.deepEqual(model(`BEGIN; ${queries} COMMIT;`), model(""));
  assert.deepEqual(failures("BEGIN; COMMIT; TABLE t;")[0]?.[0], "StatementAfterCommit");
  assert.match(failures("BEGIN; COMMIT; TABLE t;")[0]![1]!, /^TABLE comes after COMMIT:/);
});

test("VALUES and TABLE views name their columns", () => {
  for (const sql of [
    "CREATE VIEW v AS VALUES (1, 'a'); SELECT column1, column2 FROM v;",
    "CREATE VIEW v AS TABLE u; SELECT x, y FROM v;",
    "CREATE VIEW v AS SELECT FROM u;",
    "CREATE VIEW v AS TABLE u; ALTER TABLE u RENAME COLUMN x TO z; SELECT x FROM v;",
    "CREATE VIEW v AS TABLE u; ALTER TABLE u RENAME TO other; SELECT x FROM v;",
  ]) {
    assert.deepEqual(failures(sql), [], sql);
  }
});

test("INSERT … TABLE lowers as INSERT … SELECT *", () => {
  const flow = (sql: string) => only(sql).flow;
  assert.deepEqual(flow("INSERT INTO u TABLE u;"), flow("INSERT INTO u SELECT * FROM u;"));
});

const source = `${structure}CREATE TABLE other (z integer);
SELECT lower(b) FROM t JOIN u ON t.id = u.x;
TABLE t;
`;

test("the language service highlights the tables of a query and outlines nothing for it", () => {
  const analysis = languageService.analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  assert.deepEqual(
    analysis.symbols.map((symbol) => symbol.name),
    ["t", "u", "w", "other"],
  );
  for (const [text, name] of [
    ["FROM t JOIN", "t"],
    ["JOIN u", "u"],
    ["TABLE t;\n", "t"],
  ] as const) {
    const at = source.indexOf(text) + text.indexOf(` ${name}`) + 1;
    const found = referenceAt(analysis, at);
    assert.ok(found, text);
    assert.equal(found.key, analysis.declarations.find((item) => item.nameKey === name)?.key, text);
  }
});

test("select-list, grouping and WINDOW names are checked and read", () => {
  const columns = (sql: string) => {
    const { reads } = only(sql).use;
    return reads === "every table" ? [] : reads.columns.map(({ column }) => column).sort();
  };
  for (const [sql, read] of [
    ["SELECT public.t.* FROM t;", ["a", "b", "id"]],
    ["SELECT t.* FROM public.t CROSS JOIN u;", ["a", "b", "id"]],
    ["SELECT EXISTS (SELECT t.* FROM u) FROM t;", ["a", "b", "id"]],
    ["SELECT DISTINCT ON (id) a FROM t;", ["a", "id"]],
    ["SELECT DISTINCT ON (x) a AS x FROM t;", ["a"]],
    ["SELECT FROM t GROUP BY GROUPING SETS (a, ROLLUP ((b, id)));", ["a", "b", "id"]],
    ["SELECT b AS a FROM t GROUP BY a, CUBE (b);", ["a", "b"]],
    ["SELECT b AS x FROM t GROUP BY x;", ["b"]],
    [
      "SELECT FROM t WINDOW w AS (PARTITION BY a ORDER BY b ROWS (SELECT x FROM u) PRECEDING);",
      ["a", "b", "x"],
    ],
  ] as const) {
    assert.deepEqual(columns(sql), read, sql);
  }
  for (const sql of [
    "SELECT DISTINCT ON (nope) a FROM t;",
    "SELECT FROM t GROUP BY ROLLUP (a, (a, nope));",
    "SELECT FROM t WINDOW w AS (PARTITION BY nope);",
    "SELECT FROM t WINDOW w AS (ORDER BY nope);",
  ]) {
    assert.deepEqual(failures(sql), [["UndeclaredColumn", "SELECT: column nope is not declared"]]);
  }
  for (const [sql, name] of [
    ["SELECT nope.* FROM t;", "nope"],
    ["SELECT public.t.* FROM t AS x;", "public.t"],
    ["SELECT other.t.* FROM t;", "other.t"],
  ] as const) {
    assert.deepEqual(failures(sql), [
      ["UndeclaredTable", `SELECT: relation ${name} is not declared by an earlier statement`],
    ]);
  }
});

test("DISTINCT ON, grouping sets and WINDOW make rows opaque", () => {
  for (const sql of [
    "SELECT DISTINCT ON (a) a FROM t;",
    "SELECT a FROM t GROUP BY a;",
    "SELECT FROM t GROUP BY ();",
    "SELECT a FROM t GROUP BY GROUPING SETS (a);",
    "SELECT a FROM t GROUP BY ROLLUP (a);",
    "SELECT a FROM t GROUP BY CUBE (a);",
    "SELECT a FROM t WINDOW w AS ();",
    "INSERT INTO u (x) SELECT a FROM t WINDOW w AS (ORDER BY a);",
  ]) {
    assert.equal(only(sql).flow.rows.shape._tag, "Opaque", sql);
  }
});

test("a column rename reaches the new clauses of a view", () => {
  const { result } = replay(
    "CREATE VIEW v AS SELECT DISTINCT ON (a) public.t.a FROM t GROUP BY ROLLUP (a) WINDOW w AS (PARTITION BY a);\n" +
      "ALTER TABLE t RENAME COLUMN a TO z;",
  );
  assert.equal(result._tag, "Success");
  const view =
    result._tag === "Success" ? result.success.views?.find((item) => item.name === "v") : undefined;
  const { body } = view!.query as unknown as { body: Record<string, unknown> };
  const z = { _tag: "ColumnReference", column: "z" };
  // DISTINCT ON names the output column, which keeps its name.
  assert.deepEqual(body["distinctOn"], [{ _tag: "ColumnReference", column: "a" }]);
  assert.deepEqual(body["groupBy"], [{ _tag: "Rollup", items: [z] }]);
  assert.deepEqual(body["windows"], [{ definition: { partitionBy: [z] }, name: "w" }]);
});

test("the language service completes table names in a query", () => {
  for (const typed of ["SELECT * FROM ", "TABLE ", "SELECT 1 UNION SELECT a FROM "]) {
    const text = `${structure}${typed}`;
    const completion = languageService.complete!(text, text.length);
    assert.equal(completion?.expected, "table", typed);
    const analysis = languageService.analyze(structure);
    assert.deepEqual(
      completionCandidates(completion!, [analysis]).map((item) => item.text),
      ["t", "u"],
      typed,
    );
  }
});

test("a set_config of search_path that may not run, or with a computed name, is refused", () => {
  for (const [sql, code] of [
    ["SELECT set_config(current_setting('a'), 'x', true);", "OpaqueStatement"],
    ["INSERT INTO u SELECT set_config('search_path', 'x', false), 'y';", "OpaqueStatement"],
    [
      "WITH s AS (SELECT set_config('search_path', 'x', false)) SELECT * FROM s;",
      "OpaqueStatement",
    ],
  ] as const) {
    const found = failures(sql);
    assert.equal(found.length, 1, sql);
    assert.equal(found[0]![0], code, sql);
    assert.match(String(found[0]![1]), /search_path|setting name/, sql);
  }
  for (const sql of [
    "SELECT set_config('application_name', 'x', false);",
    "SELECT pg_catalog.set_config('search_path', '', false);",
    "SELECT set_config('SEARCH_PATH', 'x', true);",
    "SELECT other.set_config('search_path', 'x', false);",
  ]) {
    assert.deepEqual(failures(sql), [], sql);
  }
});

const callee = (volatility: string) =>
  `CREATE FUNCTION f() RETURNS int LANGUAGE sql ${volatility} AS $$ SELECT 1 $$;\n`;
const writer = "CREATE FUNCTION f() RETURNS void LANGUAGE sql AS $$ DELETE FROM t $$;\n";

test("a call of a declared function that may write writes every table", () => {
  for (const declaration of [writer, callee("VOLATILE")]) {
    const { flow, use } = only(`${declaration}SELECT f();`);
    assert.equal(flow.sideWrites, "every table", declaration);
    assert.equal(flow.write, "none", declaration);
    assert.equal(use.writes, "every table", declaration);
    assert.equal(use.overwrites, "every column", declaration);
  }
});

test("finalize asks about a query that calls a declared function that may write", () => {
  const { uses } = replay(`${writer}SELECT f();`);
  const [question] = statementQuestions({ file: "up", uses });
  assert.match(question!.question, /may write or delete anything/);
});

test("a call of an IMMUTABLE or STABLE declared function writes nothing", () => {
  for (const volatility of ["IMMUTABLE", "STABLE"]) {
    const { flow, use } = only(`${callee(volatility)}SELECT f();`);
    assert.deepEqual(flow.sideWrites, [], volatility);
    assert.deepEqual(use.writes, { columns: [], tables: [] }, volatility);
    assert.deepEqual(use.overwrites, [], volatility);
  }
  assert.deepEqual(replay(`${callee("STABLE")}SELECT f();`).uses.length, 1);
});

test("a data statement that calls a function that may write writes every table", () => {
  const { flow, use } = only(`${writer}UPDATE t SET a = f() WHERE id = 1;`);
  assert.equal(flow.sideWrites, "every table");
  assert.equal(use.writes, "every table");
});
