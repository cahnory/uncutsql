// Writes through views (ADR 0054 Decision 5.2): where each goes, in the sets and the data flow.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DataFlow, DataStatementUse, SchemaDiffError } from "@uncutsql/core";

import { dialect, grammar } from "../src/index.ts";
import {
  acceptedViewWrites,
  defaultedInserts,
  refusedViewWrites,
  viewRowStructure,
  viewStructure,
  viewWriteOf,
} from "./fixtures/view-write-cases.ts";

const parsed = (sql: string, structure = viewStructure) => dialect.parse(`${structure}\n${sql};`);

const use = (sql: string, structure?: string): DataStatementUse => {
  const found: DataStatementUse[] = [];
  Effect.runSync(
    Effect.flatMap(parsed(sql, structure), (ast) =>
      dialect.toDatabaseSchema(ast, "after", { onDataStatement: (item) => found.push(item) }),
    ),
  );
  return found.at(-1)!;
};

const flow = (sql: string, structure?: string): DataFlow =>
  Effect.runSync(Effect.flatMap(parsed(sql, structure), (ast) => dialect.toDataFlow!(ast))).at(
    -1,
  ) as DataFlow;

const t = { name: "t", schema: "public" };
const column = (name: string) => ({ _tag: "Column", column: name, table: t }) as const;
const positive = {
  _tag: "Compare",
  left: column("a"),
  op: ">",
  right: { _tag: "Literal", value: 0 },
} as const;

test("every refusal has its code", () => {
  for (const { code, sql } of refusedViewWrites) {
    const error = Effect.runSync(
      Effect.flip(Effect.flatMap(parsed(sql), (ast) => dialect.toDatabaseSchema(ast))),
    ) as SchemaDiffError;
    assert.deepEqual(
      error.diagnostics.map((item) => item.code),
      [code],
      sql,
    );
  }
});

test("accepted view writes replay and lower", () => {
  for (const sql of acceptedViewWrites) {
    use(sql);
    flow(sql);
  }
});

test("an undeclared view column is refused before the view is looked at", () => {
  const error = Effect.runSync(
    Effect.flip(
      Effect.flatMap(parsed("UPDATE simple SET a = 1"), (ast) => dialect.toDatabaseSchema(ast)),
    ),
  ) as SchemaDiffError;
  assert.deepEqual(
    error.diagnostics.map((item) => [item.code, item.message]),
    [["UndeclaredColumn", "UPDATE public.simple: view public.simple has no column a"]],
  );
});

test("an INSTEAD OF trigger writes: no target and every table", () => {
  for (const sql of ["UPDATE joined SET id = 1", "UPDATE over_joined SET id = 1"]) {
    const found = flow(sql);
    assert.equal(found.target, undefined, sql);
    assert.equal(found.write, "update", sql);
    assert.equal(found.sideWrites, "every table", sql);
    assert.deepEqual(found.assignments, [], sql);
    assert.equal(found.domains, undefined, sql);
    const facts = use(sql);
    assert.equal(facts.target, undefined, sql);
    assert.equal(facts.writes, "every table", sql);
  }
});

test("an updatable view writes its base table under the base column names", () => {
  const facts = use("UPDATE simple SET n = n + 1 WHERE id = 1");
  assert.deepEqual(facts.target, t);
  assert.deepEqual(facts.overwrites, ["a"]);
  assert.deepEqual(facts.writes, { columns: [{ column: "a", table: t }], tables: [t] });
  assert.ok(facts.reads !== "every table");
  assert.ok(facts.reads.tables.some((table) => table.name === "simple"));
  const found = flow("UPDATE simple SET n = n WHERE id = 1");
  assert.deepEqual(found.target, t);
  assert.deepEqual(found.assignments, [{ column: "a", value: column("a") }]);
  assert.deepEqual(found.rows.shape, {
    _tag: "Filtered",
    condition: {
      _tag: "And",
      conditions: [
        { _tag: "Compare", left: column("id"), op: "=", right: { _tag: "Literal", value: 1 } },
        positive,
      ],
    },
  });
  assert.deepEqual(
    found.domains?.targets.map((item) => item.column),
    ["a"],
  );
});

test("an insert maps its columns and takes the base defaults", () => {
  const found = flow("INSERT INTO simple VALUES (1, 2)");
  assert.deepEqual(found.target, t);
  assert.deepEqual(
    found.assignments.map((item) => [
      item.column,
      item.value._tag === "Literal" && item.value.value,
    ]),
    [
      ["id", 1],
      ["a", 2],
      ["b", "x"],
    ],
  );
  assert.deepEqual(use("INSERT INTO nested VALUES (3, 3)").writes, {
    columns: [
      { column: "id", table: t },
      { column: "a", table: t },
    ],
    tables: [t],
  });
});

test("nested views keep every WHERE", () => {
  const found = flow("DELETE FROM nested");
  assert.deepEqual(found.target, t);
  assert.deepEqual(found.rows.shape, {
    _tag: "Filtered",
    condition: {
      _tag: "And",
      conditions: [positive, { _tag: "IsNull", negated: false, value: column("b") }],
    },
  });
});

test("a WHERE that is not lowered stays opaque over the base columns", () => {
  const found = flow(
    "DELETE FROM v",
    "CREATE TABLE t (a integer);\nCREATE VIEW v AS SELECT a AS n FROM t WHERE a + 1 > 2;",
  );
  assert.deepEqual(found.rows.shape, {
    _tag: "Filtered",
    condition: { _tag: "OpaqueCondition", reads: [{ column: "a", table: t }] },
  });
});

test("columns that swap names through a view stay apart", () => {
  const structure =
    "CREATE TABLE t (id integer PRIMARY KEY, a integer, b integer);\nCREATE VIEW v AS SELECT id, a AS b, b AS a FROM t;";
  assert.deepEqual(flow("UPDATE v SET a = b", structure).assignments, [
    { column: "b", value: column("a") },
  ]);
  const upsert = flow(
    "INSERT INTO v VALUES (1, 2, 3) ON CONFLICT (id) DO UPDATE SET a = excluded.b",
    structure,
  );
  // `excluded.b` is the base column `a`, so `b` may change.
  assert.equal(upsert.assignments.find((item) => item.column === "b")?.value._tag, "Case");
});

test("base table triggers and foreign-key actions fire as for a direct write", () => {
  const structure = `CREATE TABLE t (id integer PRIMARY KEY);
CREATE TABLE c (t integer REFERENCES t ON DELETE CASCADE);
CREATE VIEW v AS SELECT id FROM t;`;
  assert.deepEqual(flow("DELETE FROM v", structure).sideWrites, [{ name: "c", schema: "public" }]);
});

test("a write through a view may abort, as every write", () => {
  assert.equal(flow("UPDATE simple SET n = 1").mayAbort, true);
});

test("an insert fills an omitted column with the view default first (ADR 0061 Decision 4.3)", () => {
  const stored = (sql: string) =>
    Object.fromEntries(
      flow(sql, viewRowStructure).assignments.map(({ column, value }) => [
        column,
        value._tag === "Literal" ? value.value : value._tag,
      ]),
    );
  const [byList, byDefault, byPosition, below, renamed, renamedDefault, belowDefault, selected] =
    defaultedInserts.map(([sql]) => stored(sql));
  const viewDefault = { a: 1, b: "view", c: 7 };
  assert.deepEqual(byList, { id: 1, ...viewDefault });
  assert.deepEqual(byDefault, { id: 2, ...viewDefault });
  assert.deepEqual(byPosition, { id: 3, ...viewDefault });
  // The highest view's default comes first, then those under it, then the base table's.
  assert.deepEqual(below, { id: 4, ...viewDefault, a: 42 });
  assert.deepEqual(renamed, { id: 5, ...viewDefault, b: "renamed" });
  assert.deepEqual(renamedDefault, { id: 6, ...viewDefault, b: "renamed" });
  assert.deepEqual(belowDefault, { id: 7, ...viewDefault, a: 42 });
  // A `SELECT` without `FROM` is not lowered; the omitted columns are.
  assert.deepEqual(selected, { id: "Opaque", ...viewDefault });
  const merged = flow(defaultedInserts.at(-1)![0], viewRowStructure);
  assert.deepEqual(
    merged.assignments.map(({ column, value }) => [
      column,
      value._tag === "Literal" ? value.value : value._tag,
    ]),
    [
      ["id", "Opaque"],
      ["a", 42],
      ["b", "view"],
      ["c", 7],
    ],
  );
  // A write that omits nothing keeps its flow.
  assert.deepEqual(
    flow("INSERT INTO v VALUES (1, 2, 'b', 3)", viewRowStructure).assignments,
    flow("INSERT INTO t VALUES (1, 2, 'b', 3)", viewRowStructure).assignments,
  );
});

test("a check option records the conditions it checks, LOCAL or CASCADED (ADR 0061 Decision 4.2)", () => {
  const checks = (sql: string) => {
    const found = viewWriteOf(viewRowStructure, sql);
    assert.equal(found?._tag, "Table", sql);
    return (found as Extract<typeof found, { _tag: "Table" }>).checks.map((check) => [
      check.view.name,
      Effect.runSync(grammar.expression.encode(check.condition)),
    ]);
  };
  const s1 = ["s1", "a > 0"];
  // `LOCAL` checks the view's own `WHERE`; `CASCADED` those of the views under it too.
  assert.deepEqual(checks("INSERT INTO s2 VALUES (1, -5)"), [["s2", "a < 10"]]);
  assert.deepEqual(checks("INSERT INTO s3 VALUES (3, -5)"), [s1, ["s3", "a < 10"]]);
  // A view above a `CASCADED` one checks under it, not its own `WHERE`.
  assert.deepEqual(checks("INSERT INTO s4 VALUES (5, -5)"), [s1, ["s3", "a < 10"]]);
  assert.deepEqual(checks("UPDATE s3 SET a = 1"), [s1, ["s3", "a < 10"]]);
  assert.deepEqual(
    checks(
      "MERGE INTO s2 USING (VALUES (1)) AS n (k) ON s2.id = n.k WHEN NOT MATCHED THEN INSERT VALUES (n.k, 1)",
    ),
    [["s2", "a < 10"]],
  );
  // Nothing is checked without a check option, nor by a `DELETE`.
  assert.deepEqual(checks("INSERT INTO s1 VALUES (7, -1)"), []);
  assert.deepEqual(checks("DELETE FROM s3"), []);
  assert.deepEqual(
    checks("MERGE INTO s3 USING (VALUES (1)) AS n (k) ON s3.id = n.k WHEN MATCHED THEN DELETE"),
    [],
  );
  // The flow keeps `mayAbort`: a row that fails a checked condition aborts (44000).
  for (const sql of ["INSERT INTO s2 VALUES (2, 20)", "INSERT INTO s3 VALUES (3, -5)"]) {
    const found = flow(sql, viewRowStructure);
    assert.equal(found.mayAbort, true, sql);
    assert.deepEqual(found.target, { name: "s", schema: "public" }, sql);
    assert.deepEqual(
      found.assignments.map((item) => item.value._tag),
      ["Literal", "Literal"],
      sql,
    );
  }
});

test("an enum label added in the transaction is refused through a view", () => {
  const error = Effect.runSync(
    Effect.flip(
      Effect.flatMap(
        dialect.parse(`CREATE TYPE s AS ENUM ('a');
CREATE TABLE e (v s);
CREATE VIEW w AS SELECT v AS x FROM e;
BEGIN;
ALTER TYPE s ADD VALUE 'b';
INSERT INTO w (x) VALUES ('b');
COMMIT;`),
        (ast) => dialect.toDatabaseSchema(ast),
      ),
    ),
  ) as SchemaDiffError;
  assert.deepEqual(
    error.diagnostics.map((item) => item.code),
    ["NewEnumValueUsed"],
  );
});
