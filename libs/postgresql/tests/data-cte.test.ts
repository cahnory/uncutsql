// Data-modifying CTEs (ADR 0054 Decision 4.2 and 4.3): names, uses and flows on one snapshot.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { statementQuestions } from "@uncutsql/core";
import type { DataFlow, DataStatementUse } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const structure = `
CREATE TABLE t (id integer PRIMARY KEY, a integer, b integer);
CREATE TABLE s (id integer PRIMARY KEY, a integer);
CREATE TABLE u (id integer PRIMARY KEY, a integer);`;

const parsed = (sql: string) => dialect.parse(`${structure}\n${sql};`);

const uses = (sql: string): readonly DataStatementUse[] => {
  const found: DataStatementUse[] = [];
  Effect.runSync(
    Effect.flatMap(parsed(sql), (ast) =>
      dialect.toDatabaseSchema(ast, "after", { onDataStatement: (item) => found.push(item) }),
    ),
  );
  return found;
};

const flows = (sql: string): readonly DataFlow[] =>
  Effect.runSync(Effect.flatMap(parsed(sql), (ast) => dialect.toDataFlow!(ast))).filter(
    (item): item is DataFlow => item._tag === "DataFlow",
  );

const diagnostics = (sql: string): readonly string[] =>
  (
    Effect.runSync(
      Effect.flip(Effect.flatMap(parsed(sql), (ast) => dialect.toDatabaseSchema(ast))),
    ) as unknown as { diagnostics: { code: string }[] }
  ).diagnostics.map((item) => item.code);

const t = { name: "t", schema: "public" };
const s = { name: "s", schema: "public" };

test("a data-modifying CTE joins the uses; kind and target stay the statement's", () => {
  const [one] = uses("WITH d AS (DELETE FROM t WHERE a = 1 RETURNING id) SELECT id FROM d");
  assert.equal(one!.kind, "query");
  assert.equal(one!.target, undefined);
  assert.deepEqual(one!.parts, [{ kind: "delete", overwrites: [], target: t }]);
  assert.deepEqual((one!.writes as { tables: unknown }).tables, [t]);
  assert.ok(
    (one!.reads as { columns: readonly { column: string }[] }).columns.some(
      (c) => c.column === "a",
    ),
  );

  const [two] = uses(
    "WITH x AS (UPDATE t SET a = 1 RETURNING id) INSERT INTO s (id) SELECT id FROM x",
  );
  assert.equal(two!.kind, "insert");
  assert.deepEqual(two!.target, s);
  assert.deepEqual(two!.parts, [{ kind: "update", overwrites: ["a"], target: t }]);
});

test("names of a CTE and of the statement are checked against the structure before it", () => {
  assert.deepEqual(diagnostics("WITH d AS (DELETE FROM nope RETURNING *) SELECT 1"), [
    "UndeclaredTable",
  ]);
  assert.deepEqual(diagnostics("WITH d AS (DELETE FROM t RETURNING id) SELECT missing FROM d"), [
    "UndeclaredColumn",
  ]);
  assert.deepEqual(diagnostics("WITH d AS (DELETE FROM t RETURNING nope) SELECT 1"), [
    "UndeclaredColumn",
  ]);
});

test("a CTE's flows come first on one snapshot, the main statement reads old values", () => {
  const all = flows(
    "WITH x AS (UPDATE t SET a = 5 RETURNING id, a) INSERT INTO s (id, a) SELECT id, a FROM x",
  );
  assert.equal(all.length, 2);
  assert.equal(all[0]!.write, "update");
  assert.deepEqual(all[0]!.target, t);
  assert.equal(all[1]!.write, "insert");
  assert.deepEqual(all[1]!.target, s);
  assert.equal(all[0]!.statement, all[1]!.statement);
  // RETURNING carries the written value.
  const values = Object.fromEntries(all[1]!.assignments.map((item) => [item.column, item.value]));
  assert.equal((values["a"] as { value?: unknown }).value, 5);
  assert.equal(values["a"]!._tag, "Literal");
});

test("DELETE carries the columns before the statement", () => {
  const all = flows(
    "WITH d AS (DELETE FROM t RETURNING id, a) INSERT INTO s (id, a) SELECT id, a FROM d",
  );
  const values = Object.fromEntries(all[1]!.assignments.map((item) => [item.column, item.value]));
  assert.deepEqual(values["a"], { _tag: "Column", column: "a", table: t });
});

const assigned = (sql: string, column: string, at = 1) =>
  flows(sql)[at]!.assignments.find((item) => item.column === column)!.value;

test("`new` in a DELETE's RETURNING is NULL; old and unqualified names carry the column", () => {
  const into = (output: string) =>
    `WITH d AS (DELETE FROM t RETURNING ${output}) INSERT INTO s (id, a) SELECT 1, a FROM d`;
  const nothing = assigned(
    "WITH d AS (DELETE FROM t RETURNING id) INSERT INTO s (id, a) SELECT 1, NULL FROM d",
    "a",
  );
  for (const output of ["new.a", "WITH (NEW AS n) n.a AS a", "new.*"]) {
    const sql =
      output === "new.*"
        ? "WITH d AS (DELETE FROM t RETURNING new.*) INSERT INTO s (id, a) SELECT id, a FROM d"
        : into(output);
    const value = assigned(sql, "a");
    assert.notDeepEqual(value, { _tag: "Column", column: "a", table: t }, output);
    assert.equal(value._tag, nothing._tag, output);
  }
  for (const output of ["a", "old.a"]) {
    assert.deepEqual(assigned(into(output), "a"), { _tag: "Column", column: "a", table: t });
  }
});

test("under RECURSIVE a data-modifying CTE reads later CTEs; otherwise only earlier ones", () => {
  const recursive =
    "WITH RECURSIVE d AS (DELETE FROM t WHERE id IN (SELECT n FROM r) RETURNING id), r (n) AS (SELECT 1) SELECT id FROM d";
  const [part] = flows(recursive);
  assert.equal(part!.write, "delete");
  // The CTE `r` shadows a table of the same name.
  const shadowing = flows(`CREATE TABLE r (n integer);\n${recursive}`).filter(
    (flow) => flow.write === "delete",
  );
  assert.equal(shadowing.length, 1);
  assert.ok(!JSON.stringify(shadowing[0]!.reads).includes('"name":"r"'));
  assert.ok(!JSON.stringify(shadowing[0]!.rows).includes('"name":"r"'));
  assert.deepEqual(diagnostics(recursive.replace("WITH RECURSIVE", "WITH")), ["UndeclaredTable"]);
});

// Core's same-table rule (ADR 0054 Decision 2.3) reads `disjointGroup`: flows of one statement that
// write one table are unpredictable unless they share a group, which only a MERGE gives its own.
test("parts writing one table share no group; each MERGE has its own", () => {
  const writes = (sql: string) =>
    flows(sql).filter((flow) => flow.write !== undefined && flow.write !== "none");
  const same = writes(
    "WITH a AS (UPDATE t SET a = 1 RETURNING id), b AS (DELETE FROM t RETURNING id) SELECT 1",
  );
  assert.equal(same.length, 2);
  assert.ok(same.every((flow) => flow.disjointGroup === undefined));
  assert.ok(same.every((flow) => flow.statement === same[0]!.statement));
  const merges = writes(
    "WITH a AS (MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id) RETURNING t.id) MERGE INTO u USING a ON u.id = a.id WHEN MATCHED THEN DELETE WHEN NOT MATCHED THEN INSERT (id) VALUES (a.id)",
  );
  const groups = new Set(merges.map((flow) => flow.disjointGroup));
  assert.equal(merges.length, 4);
  assert.equal(groups.size, 2);
  assert.ok(!groups.has(undefined));
});

test("finalize asks for each destructive CTE, naming its table", () => {
  const found = uses("WITH d AS (DELETE FROM t RETURNING id) INSERT INTO s (id) SELECT id FROM d");
  const [question] = statementQuestions({ file: "up", uses: found });
  assert.match(question!.question, /deletes rows of `public\.t`/);
});

test("enum labels and external uses of a CTE are read like those of the statement", () => {
  const sql = `CREATE TYPE e AS ENUM ('a', 'b');
CREATE TABLE k (x e);
WITH d AS (DELETE FROM k WHERE x = 'a' RETURNING x) SELECT * FROM d;`;
  assert.doesNotThrow(() =>
    Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );
});
