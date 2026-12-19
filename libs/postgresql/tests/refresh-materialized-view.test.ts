// REFRESH MATERIALIZED VIEW and population in replay (ADR 0061 Decisions 5.3 to 5.5). Native
// checks are in `native/refresh-materialized-view.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { checkDataFlows, prepareStatementDecisions } from "@uncutsql/core";
import type { DataStatementUse, SchemaDiffError } from "@uncutsql/core";
import { dialect } from "@uncutsql/postgresql";

import { grammar } from "../src/grammar.ts";
import type { Statement } from "../src/index.ts";

const parse = (source: string) => Effect.runSync(Effect.result(dialect.parse(source)));

const statements = (source: string): readonly Statement[] => {
  const result = parse(source);
  assert.ok(
    Result.isSuccess(result),
    `${source}: ${String(Result.isFailure(result) && result.failure)}`,
  );
  return result.success as readonly Statement[];
};

const refusal = (source: string): string => {
  const result = parse(source);
  assert.ok(Result.isFailure(result), `${source} is accepted`);
  return String(result.failure);
};

const tables = "CREATE TABLE t (a integer NOT NULL, b integer);";
const view = `${tables} CREATE MATERIALIZED VIEW v AS SELECT a, b FROM t;`;

/** The messages the replay of `source` reports. */
const problems = (source: string): readonly string[] => {
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(statements(source))));
  return Result.isSuccess(result)
    ? []
    : (result.failure as SchemaDiffError).diagnostics.map(
        (item) => `${item.code}: ${item.message}`,
      );
};

const flowsOf = (source: string) => Effect.runSync(dialect.toDataFlow!(statements(source)));

const uses = (source: string): DataStatementUse[] => {
  const told: DataStatementUse[] = [];
  Effect.runSync(
    dialect.toDatabaseSchema(statements(source), "after", {
      onDataStatement: (use) => told.push(use),
    }),
  );
  return told;
};

test("every form of REFRESH MATERIALIZED VIEW round-trips to its canonical text", () => {
  const forms: readonly (readonly [string, string?])[] = [
    ["REFRESH MATERIALIZED VIEW v"],
    ["REFRESH MATERIALIZED VIEW s.v"],
    ["REFRESH MATERIALIZED VIEW CONCURRENTLY v"],
    ["REFRESH MATERIALIZED VIEW CONCURRENTLY v WITH DATA"],
    ["REFRESH MATERIALIZED VIEW v WITH DATA"],
    ["REFRESH MATERIALIZED VIEW v WITH NO DATA"],
    ['refresh materialized view "V" with no data', 'REFRESH MATERIALIZED VIEW "V" WITH NO DATA'],
  ];
  for (const [source, canonical = source] of forms) {
    const [node] = statements(source);
    assert.equal(node?._tag, "RefreshMaterializedView", source);
    assert.equal(Effect.runSync(grammar.statement.encode(node!)), canonical);
  }
  const [concurrent, plain] = statements(
    "REFRESH MATERIALIZED VIEW CONCURRENTLY s.v WITH DATA; REFRESH MATERIALIZED VIEW v;",
  );
  assert.deepEqual(
    { ...concurrent },
    { _tag: "RefreshMaterializedView", concurrently: true, name: "v", schema: "s", withData: true },
  );
  assert.equal("withData" in plain!, false);
});

test("CONCURRENTLY with WITH NO DATA is a parse error with PostgreSQL's text", () => {
  const message = refusal("REFRESH MATERIALIZED VIEW CONCURRENTLY v WITH NO DATA");
  assert.ok(
    message.includes("CONCURRENTLY and WITH NO DATA options cannot be used together"),
    message,
  );
});

test("a BEGIN ATOMIC body refuses REFRESH as a utility command", () => {
  const message = problems(
    `${view} CREATE FUNCTION f() RETURNS void LANGUAGE sql BEGIN ATOMIC REFRESH MATERIALIZED VIEW v; END;`,
  ).join("\n");
  assert.match(
    message,
    /REFRESH MATERIALIZED VIEW is not yet supported in unquoted SQL function body/,
  );
});

test("a missing view is UndeclaredView and another relation WrongObjectKind", () => {
  assert.match(problems("REFRESH MATERIALIZED VIEW nope;").join("\n"), /UndeclaredView/);
  const table = problems(`${tables} REFRESH MATERIALIZED VIEW t;`).join("\n");
  assert.match(table, /WrongObjectKind: .*"t" is not a materialized view/);
  const plain = problems(
    `${tables} CREATE VIEW p AS SELECT a FROM t; REFRESH MATERIALIZED VIEW p;`,
  );
  assert.match(plain.join("\n"), /"p" is not a table or materialized view/);
});

test("a read of a view without data is refused, through plain views too", () => {
  const empty = `${tables} CREATE MATERIALIZED VIEW v AS SELECT a, b FROM t WITH NO DATA;`;
  const message =
    /IncompatibleChange: .*materialized view "v" has not been populated\. Use the REFRESH MATERIALIZED VIEW command\./;
  for (const read of [
    "SELECT a FROM v;",
    "INSERT INTO t SELECT a, b FROM v;",
    "UPDATE t SET b = 1 WHERE a IN (SELECT a FROM v);",
    "DELETE FROM t USING v WHERE t.a = v.a;",
    "CREATE TABLE c AS SELECT a FROM v;",
    "SELECT a INTO c FROM v;",
    "CREATE MATERIALIZED VIEW w AS SELECT a FROM v;",
    "CREATE VIEW p AS SELECT a FROM v; SELECT a FROM p;",
    "CREATE MATERIALIZED VIEW m AS SELECT a, b FROM t; REFRESH MATERIALIZED VIEW m;",
  ]) {
    const found = problems(`${empty} ${read}`);
    if (read.includes("REFRESH")) {
      assert.deepEqual(found, [], read);
      continue;
    }
    assert.match(found.join("\n"), message, read);
  }
  // Not reads of the data: creations that run no query, and the view itself.
  for (const fine of [
    "CREATE VIEW p AS SELECT a FROM v;",
    "CREATE MATERIALIZED VIEW w AS SELECT a FROM v WITH NO DATA;",
    "CREATE TABLE c AS SELECT a FROM v WITH NO DATA;",
    "REFRESH MATERIALIZED VIEW v;",
    "REFRESH MATERIALIZED VIEW v WITH NO DATA;",
    "SELECT a FROM t;",
  ]) {
    assert.deepEqual(problems(`${empty} ${fine}`), [], fine);
  }
  // Another view's refresh with data reads the unpopulated one.
  const chained = problems(
    `${empty} CREATE MATERIALIZED VIEW w AS SELECT a FROM v WITH NO DATA; REFRESH MATERIALIZED VIEW w;`,
  );
  assert.match(chained.join("\n"), message);
});

test("population follows refreshes, drops, renames and moves", () => {
  const empty = `${tables} CREATE SCHEMA s; CREATE MATERIALIZED VIEW v AS SELECT a, b FROM t WITH NO DATA;`;
  assert.deepEqual(problems(`${empty} REFRESH MATERIALIZED VIEW v; SELECT a FROM v;`), []);
  assert.equal(
    problems(
      `${empty} REFRESH MATERIALIZED VIEW v; REFRESH MATERIALIZED VIEW v WITH NO DATA; SELECT a FROM v;`,
    ).length,
    1,
  );
  assert.equal(
    problems(`${empty} ALTER MATERIALIZED VIEW v RENAME TO w; SELECT a FROM w;`).length,
    1,
  );
  assert.equal(
    problems(`${empty} ALTER MATERIALIZED VIEW v SET SCHEMA s; SELECT a FROM s.v;`).length,
    1,
  );
  // A dropped view's state does not stay with its name.
  assert.deepEqual(
    problems(
      `${empty} DROP MATERIALIZED VIEW v; CREATE MATERIALIZED VIEW v AS SELECT a, b FROM t; SELECT a FROM v;`,
    ),
    [],
  );
  assert.deepEqual(problems(`${empty} DROP TABLE t CASCADE; ${tables} SELECT a FROM t;`), []);
});

test("CONCURRENTLY needs data and a unique index on plain columns without WHERE", () => {
  const unpopulated = `${view} CREATE UNIQUE INDEX v_a ON v (a); REFRESH MATERIALIZED VIEW v WITH NO DATA;`;
  assert.match(
    problems(`${unpopulated} REFRESH MATERIALIZED VIEW CONCURRENTLY v;`).join("\n"),
    /IncompatibleChange: .*CONCURRENTLY cannot be used when the materialized view is not populated/,
  );
  assert.deepEqual(
    problems(`${view} CREATE UNIQUE INDEX v_a ON v (a); REFRESH MATERIALIZED VIEW CONCURRENTLY v;`),
    [],
  );
  for (const index of [
    "",
    "CREATE INDEX v_a ON v (a);",
    "CREATE UNIQUE INDEX v_a ON v ((a + 1));",
    "CREATE UNIQUE INDEX v_a ON v (a) WHERE a > 0;",
  ]) {
    assert.match(
      problems(`${view} ${index} REFRESH MATERIALIZED VIEW CONCURRENTLY v;`).join("\n"),
      /IncompatibleChange: .*cannot refresh materialized view "public.v" concurrently\. Create a unique index with no WHERE clause/,
      index,
    );
  }
});

test("REFRESH truncates the view, then fills it from its query with opaque rows", () => {
  const flows = flowsOf(`${view} REFRESH MATERIALIZED VIEW v;`).filter(
    (flow) => flow._tag === "DataFlow",
  );
  assert.equal(flows.length, 2);
  const [emptied, filled] = flows;
  assert.equal(emptied!.write, "truncate");
  assert.equal(filled!.write, "insert");
  for (const flow of flows) {
    assert.equal(flow.mayAbort, true);
    assert.deepEqual(flow.target, { name: "v", schema: "public" });
  }
  assert.deepEqual(filled!.rows.shape, { _tag: "Opaque" });
  assert.deepEqual(filled!.rows.sources, []);
  assert.deepEqual(
    filled!.assignments.map((item) => [item.column, item.value._tag]),
    [
      ["a", "Opaque"],
      ["b", "Opaque"],
    ],
  );
  assert.deepEqual(
    (filled!.reads as readonly { column: string }[]).map((item) => item.column).toSorted(),
    ["a", "b"],
  );
  assert.deepEqual(filled!.sideWrites, []);
});

test("WITH NO DATA only truncates", () => {
  const flows = flowsOf(`${view} REFRESH MATERIALIZED VIEW v WITH NO DATA;`).filter(
    (flow) => flow._tag === "DataFlow",
  );
  assert.deepEqual(
    flows.map((flow) => flow.write),
    ["truncate"],
  );
});

test("the volatile-call rule applies to the calls of the view's query", () => {
  const functions = (volatility: string) =>
    `${tables} CREATE FUNCTION f(x integer) RETURNS integer LANGUAGE sql ${volatility} AS 'SELECT x'; CREATE MATERIALIZED VIEW v AS SELECT f(a) AS a FROM t;`;
  const sideWrites = (source: string) =>
    flowsOf(`${source} REFRESH MATERIALIZED VIEW v;`)
      .filter((flow) => flow._tag === "DataFlow")
      .map((flow) => flow.sideWrites);
  assert.deepEqual(sideWrites(functions("VOLATILE")).at(-1), "every table");
  assert.deepEqual(sideWrites(functions("IMMUTABLE")).at(-1), []);
  assert.deepEqual(sideWrites(functions("STABLE")).at(-1), []);
  // `WITH NO DATA` runs no query.
  assert.deepEqual(
    flowsOf(`${functions("VOLATILE")} REFRESH MATERIALIZED VIEW v WITH NO DATA;`)
      .filter((flow) => flow._tag === "DataFlow")
      .map((flow) => flow.sideWrites),
    [[]],
  );
  const refresh = uses(`${functions("VOLATILE")} REFRESH MATERIALIZED VIEW v;`).at(-1)!;
  assert.equal(refresh.writes, "every table");
});

test("the cost preview locks the view: EXCLUSIVE with CONCURRENTLY, else ACCESS EXCLUSIVE", () => {
  const indexed = `${view} CREATE UNIQUE INDEX v_a ON v (a);`;
  const lock = (refresh: string) =>
    flowsOf(`${indexed} ${refresh}`)
      .flatMap((flow) => (flow._tag === "DataFlow" ? (flow.costs ?? []) : []))
      .filter((item) => item._tag === "Lock");
  assert.deepEqual(lock("REFRESH MATERIALIZED VIEW v;"), [
    {
      _tag: "Lock",
      blocks: "reads and writes",
      mode: "ACCESS EXCLUSIVE",
      table: { name: "v", schema: "public" },
    },
  ]);
  assert.deepEqual(lock("REFRESH MATERIALIZED VIEW CONCURRENTLY v;"), [
    { _tag: "Lock", blocks: "writes", mode: "EXCLUSIVE", table: { name: "v", schema: "public" } },
  ]);
  assert.equal(lock("REFRESH MATERIALIZED VIEW v WITH NO DATA;").length, 1);
});

test("finalize asks no question about REFRESH, and the checks of the flows find nothing", () => {
  const source = `${view} CREATE UNIQUE INDEX v_a ON v (a); REFRESH MATERIALIZED VIEW v; REFRESH MATERIALIZED VIEW CONCURRENTLY v; REFRESH MATERIALIZED VIEW v WITH NO DATA;`;
  const told = uses(source);
  assert.equal(told.length, 3);
  for (const use of told) {
    assert.equal(use.kind, "query");
    assert.equal(use.target, undefined);
    assert.deepEqual(use.overwrites, []);
    assert.deepEqual(use.writes, { columns: [], tables: [] });
  }
  const pending = Effect.runSync(
    Effect.result(prepareStatementDecisions([{ file: "up", uses: told }])),
  );
  assert.ok(Result.isSuccess(pending));
  assert.deepEqual(pending.success.decisions, []);
  const schema = Effect.runSync(dialect.toDatabaseSchema(statements(view)));
  const checks = checkDataFlows({
    after: Effect.runSync(dialect.toDatabaseSchema(statements(source))),
    answers: [],
    before: [],
    flows: flowsOf(source).filter((flow) => flow.statement > 3),
    schema,
    typeChange: dialect.typeChange,
  });
  assert.deepEqual(checks.refusals, []);
  assert.deepEqual(checks.risks, []);
});
