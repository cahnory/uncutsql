// `LOCK TABLE` (ADR 0075 Decision 10.4): its forms, the relations it locks and their costs.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const setup = `CREATE TABLE p (a integer) PARTITION BY RANGE (a);
CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10) PARTITION BY RANGE (a);
CREATE TABLE p11 PARTITION OF p1 FOR VALUES FROM (0) TO (5);
CREATE TABLE base (a integer);
CREATE TABLE child () INHERITS (base);
CREATE TABLE grand () INHERITS (child);
CREATE TABLE s (a integer);
CREATE TABLE u (a integer);
CREATE FOREIGN DATA WRAPPER w;
CREATE SERVER srv FOREIGN DATA WRAPPER w;
CREATE FOREIGN TABLE f (a integer) SERVER srv;
CREATE FOREIGN TABLE fc () INHERITS (u) SERVER srv;
CREATE SEQUENCE sq;
CREATE MATERIALIZED VIEW m AS SELECT a FROM s;
CREATE INDEX s_a ON s (a);
CREATE TYPE comp AS (a integer);
CREATE VIEW v1 AS SELECT a FROM base;
CREATE VIEW v2 AS WITH x AS (SELECT a FROM ONLY u), y AS (SELECT a FROM s)
  SELECT a FROM v1 WHERE a IN (SELECT a FROM x) AND a IN (SELECT a FROM p)
    AND EXISTS (SELECT 1 FROM f) AND EXISTS (SELECT 1 FROM m) AND EXISTS (SELECT 1 FROM sq);
`;

/** The flow of the last statement of `sql`, after the setup and a `BEGIN`. */
const last = (sql: string) =>
  Effect.runSync(
    Effect.flatMap(dialect.parse(`${setup}BEGIN;\n${sql}`), (ast) => dialect.toDataFlow!(ast)),
  ).at(-1)!;

/** The relations the flow of `sql` locks, and those its costs name. */
const locked = (sql: string) => {
  const flow = last(sql);
  assert.ok(flow._tag === "DataFlow", sql);
  return {
    costs: (flow.costs ?? []).map((item) =>
      item._tag === "Lock" ? `${item.mode} ${item.table!.name}` : item._tag,
    ),
    sources: flow.rows.sources.map((table) => table.name),
    write: flow.write,
  };
};

const under = (mode: string, ...names: readonly string[]) => names.map((name) => `${mode} ${name}`);

test("LOCK prints canonically, with TABLE and the mode", () => {
  const printed = (sql: string) =>
    Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.format(ast))).trim();
  assert.equal(printed("lock t"), "LOCK TABLE t IN ACCESS EXCLUSIVE MODE;");
  assert.equal(
    printed("LOCK ONLY (s.t), u *, ONLY v IN row share MODE NOWAIT"),
    "LOCK TABLE ONLY s.t, u, ONLY v IN ROW SHARE MODE NOWAIT;",
  );
  assert.equal(printed("LOCK ONLY t, u"), "LOCK TABLE ONLY t, u IN ACCESS EXCLUSIVE MODE;");
});

test("SHARE and stronger modes cost a lock of each relation, weaker ones nothing", () => {
  for (const mode of ["SHARE", "SHARE ROW EXCLUSIVE", "EXCLUSIVE", "ACCESS EXCLUSIVE"]) {
    assert.deepEqual(locked(`LOCK s IN ${mode} MODE`).costs, [`${mode} s`], mode);
  }
  for (const mode of ["ACCESS SHARE", "ROW SHARE", "ROW EXCLUSIVE", "SHARE UPDATE EXCLUSIVE"]) {
    assert.deepEqual(
      locked(`LOCK s IN ${mode} MODE`),
      { costs: [], sources: ["s"], write: "none" },
      mode,
    );
  }
});

test("a parent is locked with its descendants and partitions unless ONLY", () => {
  const all = (sql: string, ...names: readonly string[]) =>
    assert.deepEqual(
      locked(sql),
      { costs: under("ACCESS EXCLUSIVE", ...names), sources: names, write: "none" },
      sql,
    );
  all("LOCK base", "base", "child", "grand");
  all("LOCK ONLY base", "base");
  all("LOCK p", "p", "p1", "p11");
  all("LOCK ONLY p", "p");
  all("LOCK u", "u", "fc");
  all("LOCK ONLY child, child, base", "child", "grand", "base");
});

test("a view locks what its query reads, at any depth", () => {
  const every = ["v2", "v1", "base", "child", "grand", "u", "s", "p", "p1", "p11"];
  for (const sql of ["LOCK v2 IN SHARE MODE", "LOCK ONLY v2 IN SHARE MODE"]) {
    const found = locked(sql);
    assert.deepEqual(found.sources.toSorted(), every.toSorted(), sql);
    assert.deepEqual(found.costs, under("SHARE", ...found.sources), sql);
  }
});

test("temporary relations cost nothing, and what a temporary view reads is not listed", () => {
  const found = locked(`CREATE TEMP TABLE tt (a integer);
    CREATE TEMP VIEW tv AS SELECT a FROM s;
    LOCK tt, tv`);
  assert.deepEqual(found, { costs: [], sources: ["tt", "tv"], write: "none" });
});

test("the lock generate writes is a structure flow that costs the descendants too", () => {
  const flow = last("LOCK TABLE public.base IN ACCESS EXCLUSIVE MODE");
  assert.ok(flow._tag === "StructureFlow");
  assert.equal(flow.costs?.length, 3);
});

test("every other relation is refused as PostgreSQL refuses it", () => {
  const diagnostics = (sql: string) =>
    (
      Effect.runSync(
        Effect.flip(
          Effect.flatMap(dialect.parse(`${setup}BEGIN;\n${sql}`), (ast) =>
            dialect.toDatabaseSchema(ast),
          ),
        ),
      ) as SchemaDiffError
    ).diagnostics.map((item) => `${item.code} ${item.message}`);
  for (const name of ["f", "m", "sq", "s_a", "comp"]) {
    assert.deepEqual(diagnostics(`LOCK s, ${name}`), [
      `WrongObjectKind LOCK TABLE public.${name}: cannot lock relation "${name}"`,
    ]);
  }
  assert.deepEqual(diagnostics("CREATE TEMP SEQUENCE ts; LOCK ts"), [
    'WrongObjectKind LOCK TABLE public.ts: cannot lock relation "ts"',
  ]);
  assert.match(diagnostics("LOCK s, nothing")[0]!, /^UndeclaredTable /);
});
