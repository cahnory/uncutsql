// Top-level queries, `VALUES` and `TABLE` bodies (ADR 0054 Decision 3).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { completionCandidates, referenceAt, SchemaDiffError } from "@uncutsql/core";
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
  assert.deepEqual(failures("BEGIN; COMMIT; TABLE t;")[0]?.[0], "DataStatementAfterCommit");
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
