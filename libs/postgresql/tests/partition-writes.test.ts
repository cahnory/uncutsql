// Reads and writes on a partition tree (ADR 0056 Decisions 4.3, 4.4 and 5.4, PGT-08-8): the reads of
// every partition, one write flow per leaf partition filtered by its bound, key updates opaque.
// `tests/native/partition-writes.ts` compares the same statements with PostgreSQL's rows.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { Condition, DataFlow, RowShape } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

// A two-level tree: `p` by range of `a`, `m` (a partition) by list of `b`, `l1` and `l2` its leaves.
const tree = `CREATE TABLE p (a integer, b text, c text) PARTITION BY RANGE (a);
CREATE TABLE m PARTITION OF p FOR VALUES FROM (0) TO (100) PARTITION BY LIST (b);
CREATE TABLE l1 PARTITION OF m FOR VALUES IN ('x');
CREATE TABLE l2 PARTITION OF m DEFAULT;
CREATE TABLE r PARTITION OF p FOR VALUES FROM (100) TO (200);
CREATE TABLE z (k integer);
`;

const flowsOf = (sql: string): readonly DataFlow[] =>
  Effect.runSync(
    Effect.flatMap(dialect.parse(tree + sql), (ast) => dialect.toDataFlow!(ast)),
  ).filter((item): item is DataFlow => item._tag === "DataFlow");

/** The flows of the last statement of `sql`, as "write target". */
const writtenBy = (sql: string) =>
  flowsOf(sql).map((flow) => `${flow.write}${flow.target ? ` ${flow.target.name}` : ""}`);

const shapes = (sql: string): readonly RowShape["_tag"][] =>
  flowsOf(sql).map((flow) => flow.rows.shape._tag);

const keyed = (shape: RowShape): readonly string[] => {
  const columns = (item: Condition): string[] =>
    item._tag === "OpaqueCondition"
      ? item.reads.map((read) => read.column)
      : item._tag === "And"
        ? item.conditions.flatMap(columns)
        : [];
  return shape._tag === "Filtered" ? columns(shape.condition) : [];
};

test("a read of a partitioned table lists every partition, `ONLY` reads none", () => {
  const read = (sql: string) => {
    const flow = flowsOf(sql).at(-1)!;
    return {
      reads: flow.reads === "every table" ? [] : [...new Set(flow.reads.map((r) => r.table.name))],
      shape: flow.rows.shape._tag,
      sources: flow.rows.sources.map((table) => table.name),
    };
  };
  assert.deepEqual(read("SELECT a FROM p"), {
    reads: ["l1", "l2", "m", "p", "r"],
    shape: "Opaque",
    sources: ["l1", "l2", "r"],
  });
  assert.deepEqual(read("SELECT a FROM ONLY p").sources, ["p"]);
  assert.deepEqual(read("SELECT a FROM ONLY p").reads, ["p"]);
  assert.deepEqual(read("SELECT a FROM l1").sources, ["l1"]);
  assert.deepEqual(read("SELECT a FROM l1").reads, ["l1"]);
  assert.deepEqual(read("SELECT a FROM m").sources, ["l1", "l2"]);
});

test("each write kind on a partitioned table is one flow per leaf, kept by the bound", () => {
  assert.deepEqual(writtenBy("UPDATE p SET c = 'x' WHERE a > 5"), [
    "update r",
    "update l1",
    "update l2",
  ]);
  assert.deepEqual(writtenBy("DELETE FROM p WHERE a > 5"), ["delete r", "delete l1", "delete l2"]);
  assert.deepEqual(writtenBy("INSERT INTO p (a, b) VALUES (1, 'x')"), [
    "insert r",
    "insert l1",
    "insert l2",
  ]);
  assert.deepEqual(writtenBy("TRUNCATE p"), ["truncate r", "truncate l1", "truncate l2"]);
  assert.deepEqual(
    writtenBy(
      "MERGE INTO p USING z ON p.a = z.k WHEN MATCHED THEN DELETE WHEN NOT MATCHED THEN INSERT (a) VALUES (z.k)",
    ),
    ["delete r", "delete l1", "delete l2", "insert r", "insert l1", "insert l2"],
  );
  // The bound reads the key columns of the partitioned ancestors, with the statement's own filter.
  const [first, second, third] = flowsOf("UPDATE p SET c = 'x' WHERE a > 5");
  assert.deepEqual(keyed(first!.rows.shape), ["a"]);
  assert.deepEqual(keyed(second!.rows.shape), ["a", "b"]);
  assert.deepEqual(keyed(third!.rows.shape), ["a", "b"]);
  assert.deepEqual(shapes("TRUNCATE p"), ["Filtered", "Filtered", "Filtered"]);
});

test("an UPDATE that assigns a key column has opaque rows", () => {
  assert.deepEqual(shapes("UPDATE p SET a = a + 1"), ["Opaque", "Opaque", "Opaque"]);
  // The key of a sub-partition moves rows among its own leaves only.
  assert.deepEqual(shapes("UPDATE p SET b = 'y'"), ["Filtered", "Opaque", "Opaque"]);
  assert.deepEqual(shapes("UPDATE p SET c = 'y'"), ["Filtered", "Filtered", "Filtered"]);
  assert.deepEqual(shapes("MERGE INTO p USING z ON p.a = z.k WHEN MATCHED THEN UPDATE SET a = 1"), [
    "Opaque",
    "Opaque",
    "Opaque",
  ]);
});

test("`ONLY` on a partitioned table writes nothing, a partition is a plain write", () => {
  assert.deepEqual(writtenBy("UPDATE ONLY p SET c = 'x'"), ["none"]);
  assert.deepEqual(writtenBy("DELETE FROM ONLY p"), ["none"]);
  assert.deepEqual(writtenBy("UPDATE l1 SET c = 'x'"), ["update l1"]);
  assert.deepEqual(shapes("UPDATE l1 SET c = 'x'"), ["Total"]);
  assert.deepEqual(writtenBy("UPDATE m SET c = 'x'"), ["update l1", "update l2"]);
  assert.deepEqual(writtenBy("TRUNCATE l1"), ["truncate l1"]);
  assert.deepEqual(shapes("TRUNCATE l1"), ["Total"]);
});

test("`TRUNCATE ONLY` of a partitioned table is refused as PostgreSQL refuses it", () => {
  const failure = Effect.runSync(
    Effect.result(
      Effect.flatMap(dialect.parse(`${tree}TRUNCATE ONLY p;`), (ast) =>
        dialect.toDatabaseSchema(ast),
      ),
    ),
  );
  assert.equal(failure._tag, "Failure");
  assert.match(JSON.stringify(failure), /cannot truncate only a partitioned table/);
  assert.deepEqual(writtenBy("TRUNCATE ONLY l1"), ["truncate l1"]);
});

test("the use facts list each partition among the tables written", () => {
  const flows = flowsOf("UPDATE p SET c = 'x'");
  assert.deepEqual(
    flows.map((flow) => flow.target?.name),
    ["r", "l1", "l2"],
  );
});

test("a partitioned table fires its statement triggers once, its partitions their row triggers", () => {
  const triggers =
    "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'; CREATE TRIGGER sp AFTER UPDATE ON p FOR EACH STATEMENT EXECUTE FUNCTION f(); CREATE TRIGGER rp AFTER UPDATE ON p FOR EACH ROW EXECUTE FUNCTION f(); CREATE TRIGGER sl AFTER UPDATE ON l1 FOR EACH STATEMENT EXECUTE FUNCTION f(); ";
  const fired = flowsOf(`${triggers}UPDATE p SET c = 'x'`).map((flow) =>
    (flow.costs ?? []).flatMap((item) =>
      item._tag === "TriggersFire" ? [`${item.table.name}:${item.triggers.join()}`] : [],
    ),
  );
  // `rp` is cloned onto each leaf, so it fires there; `sl` is the statement trigger of a partition.
  assert.deepEqual(fired, [["r:rp", "p:sp"], ["l1:rp"], ["l2:rp"]]);
  assert.ok(fired[0]!.some((item) => item.startsWith("p:sp")));
  assert.ok(!fired.flat().some((item) => item.includes("sl")));
});
