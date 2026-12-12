// Read-only `WITH` (ADR 0054 Decision 4.1): round trips, names and data flows.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DataFlow, SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const tables = `CREATE TABLE t (a int PRIMARY KEY, b int, c text);
CREATE TABLE u (a int PRIMARY KEY, d int);
CREATE TABLE z (k int, n text);
`;

const flow = (source: string) => {
  const found = Effect.runSync(
    Effect.flatMap(dialect.parse(`${tables}${source};`), (ast) => dialect.toDataFlow!(ast)),
  ).at(-1) as DataFlow;
  assert.notEqual(found.reads, "every table", source);
  return found;
};
const refusal = (source: string) =>
  (
    Effect.runSync(
      Effect.flip(
        Effect.flatMap(dialect.parse(`${tables}${source};`), (ast) =>
          dialect.toDatabaseSchema(ast),
        ),
      ),
    ) as SchemaDiffError
  ).diagnostics.map((item) => item.message);
const names = (items: readonly { readonly name: string }[]) => items.map((item) => item.name);
const reads = (found: DataFlow) =>
  (found.reads === "every table" ? [] : found.reads).map(
    ({ column, table }) => `${table.name}.${column}`,
  );

test("WITH forms round trip", () => {
  const canonical = [
    "WITH w AS MATERIALIZED (VALUES (1)), v AS NOT MATERIALIZED (SELECT 1) SELECT * FROM w, v",
    "WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n FROM r) SEARCH DEPTH FIRST BY n SET s CYCLE n SET m USING p SELECT n FROM r",
    "WITH RECURSIVE r (n) AS (SELECT 1 UNION SELECT n FROM r) SEARCH BREADTH FIRST BY n, n SET s CYCLE n SET m TO 'y' DEFAULT 'n' USING p SELECT n FROM r",
    "WITH w AS (SELECT a FROM u) INSERT INTO z (k) SELECT a FROM w",
    "WITH RECURSIVE w (n) AS (SELECT 1) UPDATE t SET b = 1 WHERE a IN (SELECT n FROM w)",
    "WITH w AS (SELECT a FROM u) DELETE FROM t USING w WHERE t.a = w.a",
    "WITH w AS (SELECT a FROM u) MERGE INTO t USING w ON t.a = w.a WHEN MATCHED THEN DELETE",
    "INSERT INTO z (k) WITH w AS (SELECT a FROM u) SELECT a FROM w",
  ];
  for (const source of canonical) {
    const ast = Effect.runSync(dialect.parse(`${source};`));
    assert.equal(Effect.runSync(dialect.format(ast)), `${source};`);
  }
  assert.throws(
    () =>
      Effect.runSync(
        dialect.parse("WITH w AS (SELECT 1) CYCLE a SET m TO a DEFAULT 1 USING p SELECT 1"),
      ),
    /a constant/,
  );
  assert.throws(
    () =>
      Effect.runSync(
        dialect.parse(
          "WITH RECURSIVE w AS (SELECT 1) MERGE INTO t USING w ON TRUE WHEN MATCHED THEN DELETE",
        ),
      ),
    /WITH RECURSIVE is not supported for MERGE statement/,
  );
});

test("a non-recursive CTE lowers as the derived table of its query", () => {
  const pairs: readonly (readonly [string, string])[] = [
    [
      "WITH w AS (SELECT a, b FROM t WHERE b > 0) INSERT INTO z (k) SELECT b FROM w",
      "INSERT INTO z (k) SELECT b FROM (SELECT a, b FROM t WHERE b > 0) AS w",
    ],
    [
      "WITH w AS MATERIALIZED (SELECT a, b FROM t) INSERT INTO z (k) SELECT b FROM w",
      "INSERT INTO z (k) SELECT b FROM (SELECT a, b FROM t) AS w",
    ],
    [
      "INSERT INTO z (k) WITH w AS NOT MATERIALIZED (SELECT b FROM t) SELECT b FROM w",
      "INSERT INTO z (k) SELECT b FROM t",
    ],
    [
      "WITH w (p, q) AS (SELECT a, b FROM t), v AS (SELECT q FROM w) INSERT INTO z (k) SELECT q FROM v",
      "INSERT INTO z (k) SELECT b FROM t",
    ],
    // With RECURSIVE, a CTE that does not read itself is not recursive, and may read a later one.
    [
      "WITH RECURSIVE x AS (SELECT * FROM y), y AS (SELECT a FROM u) INSERT INTO z (k) SELECT a FROM x",
      "INSERT INTO z (k) SELECT a FROM u",
    ],
    ["WITH w AS (VALUES (1, 'x')) INSERT INTO z SELECT * FROM w", "INSERT INTO z VALUES (1, 'x')"],
    [
      "WITH w AS (SELECT a, d FROM u) UPDATE t SET b = w.d FROM w WHERE t.a = w.a",
      "UPDATE t SET b = w.d FROM (SELECT a, d FROM u) AS w WHERE t.a = w.a",
    ],
    [
      "WITH w AS (SELECT a FROM u) DELETE FROM t USING w WHERE t.a = w.a",
      "DELETE FROM t USING (SELECT a FROM u) AS w WHERE t.a = w.a",
    ],
    [
      "WITH w AS (SELECT a FROM u) MERGE INTO t USING w ON t.a = w.a WHEN MATCHED THEN DELETE",
      "MERGE INTO t USING (SELECT a FROM u) AS w ON t.a = w.a WHEN MATCHED THEN DELETE",
    ],
  ];
  for (const [source, plain] of pairs) {
    const [one, other] = [flow(source), flow(plain)];
    assert.deepEqual(one.rows, other.rows, source);
    assert.deepEqual(one.assignments, other.assignments, source);
  }
  // A CTE nothing references is still read by the statement.
  assert.deepEqual(reads(flow("WITH w AS (SELECT d FROM u) DELETE FROM t")), ["u.d"]);
});

test("a recursive CTE gives opaque rows and values over its reads", () => {
  const recursive =
    "WITH RECURSIVE r (n) AS (SELECT a FROM u UNION ALL SELECT n + 1 FROM r WHERE n < 3)";
  for (const [statement, sources] of [
    ["INSERT INTO z (k) SELECT n FROM r", ["u"]],
    ["UPDATE t SET b = 1 FROM r WHERE t.a = r.n", ["t", "u"]],
    ["DELETE FROM t USING r WHERE t.a = r.n", ["t", "u"]],
    ["SELECT * FROM r", ["u"]],
  ] as const) {
    const found = flow(`${recursive} ${statement}`);
    assert.equal(found.rows.shape._tag, "Opaque", statement);
    assert.deepEqual(names(found.rows.sources), sources, statement);
  }
  const inserted = flow(`${recursive} INSERT INTO z (k) SELECT n FROM r`).assignments[0]!.value;
  assert.deepEqual(inserted, {
    _tag: "Opaque",
    reads: [{ column: "a", table: { name: "u", schema: "public" } }],
  });
  const filtered = flow(`${recursive} DELETE FROM t WHERE a IN (SELECT n FROM r)`).rows.shape;
  assert.ok(filtered._tag === "Filtered" && filtered.condition._tag === "OpaqueCondition");
});

test("CTE names, the self-reference and the SEARCH and CYCLE columns resolve", () => {
  flow(
    "WITH RECURSIVE r (id) AS (SELECT a FROM t UNION ALL SELECT id FROM r WHERE s IS NOT NULL) SEARCH DEPTH FIRST BY id SET s CYCLE id SET m USING p SELECT id, s, m, p FROM r ORDER BY s",
  );
  // The written name is a table; the same name in the condition is the CTE.
  assert.deepEqual(
    reads(flow("WITH t AS (SELECT d FROM u) DELETE FROM t WHERE a IN (SELECT d FROM t)")),
    ["t.a", "u.d"],
  );
  assert.deepEqual(refusal("WITH w AS (SELECT a FROM u) DELETE FROM t USING w WHERE w.zz = 1"), [
    "DELETE FROM public.t: column w.zz is not declared",
  ]);
  assert.match(refusal("WITH w AS (SELECT a FROM w) DELETE FROM t")[0]!, /public\.w is not/);
  assert.match(
    refusal(
      "CREATE VIEW v AS WITH RECURSIVE r (n) AS (SELECT n FROM r UNION SELECT 1) SELECT n FROM r",
    )[0]!,
    /recursive reference to query "r" must not appear within its non-recursive term/,
  );
});
