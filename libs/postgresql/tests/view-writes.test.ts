// Writes through views (ADR 0054 Decision 5.2): where each goes, in the sets and the data flow.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DataFlow, DataStatementUse, SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import {
  acceptedViewWrites,
  refusedViewWrites,
  viewStructure,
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
