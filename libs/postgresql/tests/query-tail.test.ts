// `ORDER BY`, `LIMIT`, `OFFSET`, `FETCH` and the locking clause (ADR 0054 Decision 3).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import { completionCandidates, referenceAt, SchemaDiffError } from "@uncutsql/core";
import type { DataFlow, DataStatementUse } from "@uncutsql/core";
import { dialect, languageService, query } from "@uncutsql/postgresql";

const codec = document(query);

const print = (sql: string) =>
  Effect.runSync(Effect.flatMap(codec.decode(sql), (value) => codec.encode(value)));

const refusal = (sql: string) => String(Effect.runSync(Effect.flip(codec.decode(sql))));

const structure = `CREATE TABLE t (a integer, b integer);
CREATE TABLE u (a integer, x integer);
`;

const replay = (sql: string) => {
  const uses: DataStatementUse[] = [];
  const parsed = Effect.runSync(dialect.parse(`${structure}${sql}`));
  const result = Effect.runSync(
    Effect.result(
      dialect.toDatabaseSchema(parsed, "after", { onDataStatement: (use) => uses.push(use) }),
    ),
  );
  return { parsed, result, uses };
};

const failures = (sql: string) => {
  const { result } = replay(sql);
  return result._tag === "Failure" && result.failure instanceof SchemaDiffError
    ? result.failure.diagnostics.map(({ code, message }) => [code, message])
    : [];
};

const flowOf = (sql: string) => {
  const { parsed, result } = replay(sql);
  assert.equal(result._tag, "Success", sql);
  return Effect.runSync(dialect.toDataFlow!(parsed)).find(
    (flow): flow is DataFlow => flow._tag === "DataFlow",
  )!;
};

test("ordering, limit and locking clauses print canonically", () => {
  for (const [written, canonical] of [
    ["SELECT a FROM t ORDER BY a USING <", "SELECT a FROM t ORDER BY a USING <"],
    [
      "SELECT a FROM t ORDER BY a USING != NULLS LAST",
      "SELECT a FROM t ORDER BY a USING <> NULLS LAST",
    ],
    ["SELECT a FROM t ORDER BY a using operator(<)", "SELECT a FROM t ORDER BY a USING <"],
    [
      "SELECT a FROM t ORDER BY a USING OPERATOR(pg_catalog.>) NULLS FIRST",
      "SELECT a FROM t ORDER BY a USING OPERATOR(pg_catalog.>) NULLS FIRST",
    ],
    ["SELECT a FROM t ORDER BY a DESC NULLS FIRST", "SELECT a FROM t ORDER BY a DESC NULLS FIRST"],
    ["SELECT a FROM t LIMIT ALL", "SELECT a FROM t"],
    ["SELECT a FROM t OFFSET 2 ROWS LIMIT ALL", "SELECT a FROM t OFFSET 2"],
    ["SELECT a FROM t LIMIT (1 + 1) OFFSET 1 ROW", "SELECT a FROM t LIMIT 1 + 1 OFFSET 1"],
    ["SELECT a FROM t FETCH FIRST ROW ONLY", "SELECT a FROM t LIMIT 1"],
    ["SELECT a FROM t OFFSET 1 FETCH NEXT 2 ROWS ONLY", "SELECT a FROM t LIMIT 2 OFFSET 1"],
    [
      "SELECT a FROM t ORDER BY a FETCH NEXT ROWS WITH TIES OFFSET 1",
      "SELECT a FROM t ORDER BY a OFFSET 1 FETCH FIRST 1 ROWS WITH TIES",
    ],
    [
      "SELECT a FROM t ORDER BY a FETCH FIRST (1 + 1) ROW WITH TIES",
      "SELECT a FROM t ORDER BY a FETCH FIRST (1 + 1) ROWS WITH TIES",
    ],
    ["SELECT a FROM t FOR UPDATE", "SELECT a FROM t FOR UPDATE"],
    ["SELECT a FROM t for no key update nowait", "SELECT a FROM t FOR NO KEY UPDATE NOWAIT"],
    ["SELECT a FROM t FOR KEY SHARE SKIP LOCKED", "SELECT a FROM t FOR KEY SHARE SKIP LOCKED"],
    ["SELECT a FROM t FOR UPDATE LIMIT 1", "SELECT a FROM t LIMIT 1 FOR UPDATE"],
    [
      "SELECT t.a FROM t JOIN u ON true FOR UPDATE OF t FOR SHARE OF u NOWAIT",
      "SELECT t.a FROM t JOIN u ON TRUE FOR UPDATE OF t FOR SHARE OF u NOWAIT",
    ],
    ["(SELECT a FROM t FOR UPDATE) LIMIT 1", "SELECT a FROM t LIMIT 1 FOR UPDATE"],
    ["TABLE t FOR SHARE OF t", "TABLE t FOR SHARE OF t"],
    ["VALUES (1) ORDER BY 1 FETCH FIRST 1 ROW ONLY", "VALUES (1) ORDER BY 1 LIMIT 1"],
    [
      "SELECT a FROM t UNION SELECT a FROM u ORDER BY 1 OFFSET 1 ROWS FETCH FIRST 2 ROWS ONLY",
      "SELECT a FROM t UNION SELECT a FROM u ORDER BY 1 LIMIT 2 OFFSET 1",
    ],
  ] as const) {
    const printed = print(written);
    assert.equal(printed, canonical, written);
    assert.equal(print(printed), printed, written);
  }
});

test("the parser refuses what PostgreSQL refuses", () => {
  for (const [sql, message] of [
    ["SELECT a FROM t FETCH FIRST 1 ROWS WITH TIES", "WITH TIES cannot be specified without"],
    [
      "SELECT a FROM t ORDER BY a FETCH FIRST 1 ROWS WITH TIES FOR UPDATE SKIP LOCKED",
      "SKIP LOCKED and WITH TIES options cannot be used together",
    ],
    ["SELECT a FROM t UNION SELECT a FROM u FOR UPDATE", "not allowed with UNION"],
    ["(SELECT a FROM t FOR SHARE) UNION SELECT a FROM u", "FOR SHARE is not allowed with UNION"],
    ["VALUES (1) FOR UPDATE", "cannot be applied to VALUES"],
    ["SELECT DISTINCT a FROM t FOR UPDATE", "not allowed with DISTINCT clause"],
    ["SELECT a FROM t GROUP BY a FOR UPDATE", "not allowed with GROUP BY clause"],
    ["SELECT a FROM t HAVING true FOR UPDATE", "not allowed with HAVING clause"],
    ["SELECT count(*) FROM t FOR UPDATE", "not allowed with aggregate functions"],
    ["SELECT 1 FROM t LEFT JOIN u ON true FOR UPDATE", "nullable side of an outer join"],
    ["SELECT 1 FROM t RIGHT JOIN u ON true FOR UPDATE OF t", "nullable side of an outer join"],
    ["WITH c AS (SELECT 1) SELECT 1 FROM c FOR UPDATE OF c", "cannot be applied to a WITH query"],
    ["SELECT a FROM t FOR UPDATE OF public.t", "must specify unqualified relation names"],
    ["SELECT a FROM t LIMIT 1 FETCH FIRST 1 ROW ONLY", "a single LIMIT clause"],
    ["SELECT a FROM t FETCH FIRST 1 + 1 ROWS ONLY", "constant or a parenthesized"],
    ["SELECT a FROM t ORDER BY a ASC USING <", "USING"],
    ["SELECT a FROM t LIMIT 1 FOR UPDATE OFFSET 1", "OFFSET"],
  ] as const) {
    assert.ok(refusal(sql).includes(message), `${sql}: ${refusal(sql)}`);
  }
  assert.equal(
    print("SELECT 1 FROM t LEFT JOIN u ON true FOR UPDATE OF t"),
    "SELECT 1 FROM t LEFT JOIN u ON TRUE FOR UPDATE OF t",
  );
});

test("locking OF names are FROM items of their query level", () => {
  for (const sql of [
    "SELECT t.a FROM t JOIN u ON true FOR UPDATE OF t FOR SHARE OF u NOWAIT;",
    "SELECT y.a FROM t AS y CROSS JOIN u FOR UPDATE OF y, u;",
    "CREATE VIEW v AS SELECT a FROM t FOR UPDATE OF t;",
  ]) {
    assert.deepEqual(failures(sql), [], sql);
    assert.equal(replay(sql).result._tag, "Success", sql);
  }
  const message = (name: string, strength = "UPDATE") =>
    `relation "${name}" in FOR ${strength} clause not found in FROM clause`;
  assert.deepEqual(failures("SELECT a FROM t FOR UPDATE OF u;"), [
    ["UndeclaredTable", `SELECT: ${message("u")}`],
  ]);
  assert.deepEqual(failures("SELECT y.a FROM t AS y FOR KEY SHARE OF t;"), [
    ["UndeclaredTable", `SELECT: ${message("t", "KEY SHARE")}`],
  ]);
  assert.deepEqual(failures("SELECT (SELECT x FROM u FOR UPDATE OF t) FROM t;"), [
    ["UndeclaredTable", `SELECT: ${message("t")}`],
  ]);
  assert.deepEqual(failures("CREATE VIEW v AS SELECT a FROM t FOR SHARE OF u;"), [
    ["UndeclaredTable", `View public.v: ${message("u", "SHARE")}`],
  ]);
});

test("ordering and limit expressions are checked and read", () => {
  const { uses } = replay(
    "SELECT FROM t ORDER BY b USING < LIMIT (SELECT x FROM u) OFFSET (SELECT a FROM u);",
  );
  const { reads } = uses[0]!;
  assert.ok(reads !== "every table");
  assert.deepEqual(reads.columns.map(({ column, table }) => `${table.name}.${column}`).sort(), [
    "t.b",
    "u.a",
    "u.x",
  ]);
  for (const sql of [
    "SELECT a FROM t ORDER BY nope USING <;",
    "SELECT a FROM t LIMIT nope;",
    "SELECT a FROM t OFFSET nope;",
    "SELECT a FROM t ORDER BY a FETCH FIRST (nope) ROWS WITH TIES;",
    // PostgreSQL refuses a column of the query itself in LIMIT.
    "SELECT a FROM t LIMIT a;",
  ]) {
    assert.equal(failures(sql)[0]?.[0], "UndeclaredColumn", sql);
  }
});

test("WITH TIES and SKIP LOCKED make rows opaque, and locking costs nothing", () => {
  for (const [sql, shape] of [
    ["SELECT a FROM t FOR UPDATE;", "Total"],
    ["SELECT a FROM t WHERE a = 1 FOR UPDATE NOWAIT;", "Filtered"],
    ["SELECT a FROM t FOR UPDATE SKIP LOCKED;", "Opaque"],
    ["INSERT INTO u (x) SELECT a FROM t FOR SHARE SKIP LOCKED;", "Opaque"],
    ["INSERT INTO u (x) SELECT a FROM t FOR SHARE;", "Total"],
    ["SELECT a FROM t ORDER BY a FETCH FIRST 1 ROW WITH TIES;", "Opaque"],
    ["SELECT a FROM t FETCH FIRST 1 ROW ONLY;", "Opaque"],
    ["SELECT a FROM t OFFSET 1;", "Opaque"],
  ] as const) {
    assert.equal(flowOf(sql).rows.shape._tag, shape, sql);
  }
  assert.equal(flowOf("SELECT a FROM t FOR UPDATE;").costs, undefined);
});

test("a table rename reaches the OF names of a view", () => {
  const { result } = replay(
    "CREATE VIEW v AS SELECT a FROM t ORDER BY a LIMIT (SELECT x FROM u) FOR UPDATE OF t;\n" +
      "ALTER TABLE t RENAME TO z;",
  );
  assert.equal(result._tag, "Success");
  const view = result._tag === "Success" ? result.success.views?.[0] : undefined;
  assert.deepEqual((view!.query as unknown as { locking: unknown }).locking, [
    { of: ["z"], strength: "UPDATE" },
  ]);
});

test("the language service resolves and completes names in these clauses", () => {
  const source = `${structure}SELECT a FROM t ORDER BY a LIMIT (SELECT x FROM u) FOR UPDATE OF t;\n`;
  const analysis = languageService.analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  for (const [text, name] of [
    ["FROM u", "u"],
    ["OF t", "t"],
  ] as const) {
    const found = referenceAt(analysis, source.indexOf(text) + text.length - 1);
    assert.equal(
      found?.key,
      analysis.declarations.find((item) => item.nameKey === name)?.key,
      text,
    );
  }
  const declared = languageService.analyze(structure);
  for (const typed of [
    "SELECT a FROM t ORDER BY (SELECT x FROM ",
    "SELECT a FROM t LIMIT (SELECT x FROM ",
    "SELECT a FROM t OFFSET (SELECT x FROM ",
    "SELECT a FROM t FOR UPDATE OF ",
  ]) {
    const text = `${structure}${typed}`;
    const completion = languageService.complete!(text, text.length);
    assert.equal(completion?.expected, "table", typed);
    assert.deepEqual(
      completionCandidates(completion!, [declared]).map((item) => item.text),
      ["t", "u"],
      typed,
    );
  }
});
