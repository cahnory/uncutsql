// `MERGE` (ADR 0054 Decision 5.3): its names, its read and write sets and its flows.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DataFlow, DataStatementUse, SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { acceptedMergeNames, mergeStructure, refusedMergeNames } from "./fixtures/merge-cases.ts";

const parsed = (sql: string, structure = mergeStructure) => dialect.parse(`${structure}\n${sql};`);

const flows = (sql: string, structure?: string): readonly DataFlow[] =>
  Effect.runSync(Effect.flatMap(parsed(sql, structure), (ast) => dialect.toDataFlow!(ast))).filter(
    (item): item is DataFlow => item._tag === "DataFlow",
  );

const use = (sql: string, structure?: string): DataStatementUse => {
  const found: DataStatementUse[] = [];
  Effect.runSync(
    Effect.flatMap(parsed(sql, structure), (ast) =>
      dialect.toDatabaseSchema(ast, "after", { onDataStatement: (item) => found.push(item) }),
    ),
  );
  return found.at(-1)!;
};

const t = { name: "t", schema: "public" };
const s = { name: "s", schema: "public" };
const target = (column: string) => ({ column, table: t });
const source = (column: string) => ({ column, table: s });
const column = (name: string) => ({ _tag: "Column", ...target(name) }) as const;
const when = (...reads: readonly ReturnType<typeof target>[]) => ({
  _tag: "OpaqueCondition",
  reads,
});
const on = "MERGE INTO t USING s ON t.id = s.id";
const join = [source("id"), target("id")] as const;
const values = (flow: DataFlow) =>
  Object.fromEntries(flow.assignments.map((item) => [item.column, item.value]));

test("each name PostgreSQL refuses has its code", () => {
  for (const { code, sql } of refusedMergeNames) {
    const error = Effect.runSync(
      Effect.flip(Effect.flatMap(parsed(sql), (ast) => dialect.toDatabaseSchema(ast))),
    ) as SchemaDiffError;
    assert.deepEqual(
      error.diagnostics.map((item) => item.code),
      [code],
      sql,
    );
  }
  for (const sql of acceptedMergeNames) {
    use(sql);
  }
});

test("a WHEN after an unconditional one of its kind is a parse error", () => {
  const error = String(
    Effect.runSync(
      Effect.flip(
        dialect.parse(`${on} WHEN MATCHED THEN DELETE WHEN MATCHED AND true THEN DO NOTHING`),
      ),
    ),
  );
  assert.match(error, /unreachable WHEN clause specified after unconditional WHEN clause/);
});

test("WHEN MATCHED UPDATE is one flow of cases that keeps the column", () => {
  const [flow, ...others] = flows(
    `${on} WHEN MATCHED AND s.n > 0 THEN UPDATE SET note = CAST(s.note AS text), qty = DEFAULT`,
  );
  assert.equal(others.length, 0);
  assert.equal(flow!.write, "update");
  assert.equal(flow!.disjointGroup, 0);
  assert.deepEqual(flow!.target, t);
  assert.equal(values(flow!)["note"]!._tag, "Case");
  assert.deepEqual(values(flow!)["qty"], {
    _tag: "Case",
    branches: [
      {
        // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
        then: { _tag: "Opaque", reads: [] },
        when: when(source("id"), source("n"), target("id")),
      },
    ],
    else: column("qty"),
  });
  assert.deepEqual(flow!.rows, {
    shape: { _tag: "Filtered", condition: when(source("id"), source("n"), target("id")) },
    sources: [s, t],
  });
  assert.deepEqual(
    flow!.defaults?.map((item) => item.column),
    ["qty"],
  );
});

test("NOT MATCHED BY SOURCE joins the update flow and reads the target row", () => {
  const [flow] = flows(
    `${on} WHEN MATCHED THEN UPDATE SET qty = s.n WHEN NOT MATCHED BY SOURCE THEN UPDATE SET qty = own`,
  );
  const value = values(flow!)["qty"] as Extract<
    DataFlow["assignments"][number]["value"],
    { readonly _tag: "Case" }
  >;
  assert.deepEqual(
    value.branches.map((branch) => branch.then),
    [{ _tag: "Opaque", reads: [source("n")] }, column("own")],
  );
});

test("DELETE actions are one flow with rows filtered", () => {
  const found = flows(
    `${on} WHEN MATCHED AND s.n = 1 THEN DELETE WHEN NOT MATCHED BY SOURCE THEN DELETE`,
  );
  assert.deepEqual(
    found.map((flow) => [flow.write, flow.assignments, flow.rows.shape]),
    [
      [
        "delete",
        [],
        { _tag: "Filtered", condition: when(source("id"), source("n"), target("id")) },
      ],
    ],
  );
});

test("INSERT actions are one flow from the source, omitted columns their default", () => {
  const [flow, ...others] = flows(
    `${on} WHEN NOT MATCHED THEN INSERT (id, note) VALUES (s.id, 'new')`,
  );
  assert.equal(others.length, 0);
  assert.equal(flow!.write, "insert");
  assert.deepEqual(flow!.rows, {
    shape: { _tag: "Filtered", condition: when(...join) },
    sources: [s],
  });
  const found = values(flow!);
  assert.deepEqual(found["id"], { _tag: "Column", ...source("id") });
  assert.equal(found["note"]!._tag, "Literal");
  assert.equal(found["qty"]!._tag, "Literal");
  assert.deepEqual(found["own"], { _tag: "Null" });
});

test("several INSERT actions are a case per column; DEFAULT and DEFAULT VALUES default", () => {
  const [flow] = flows(
    `${on} WHEN NOT MATCHED AND s.n > 0 THEN INSERT VALUES (s.id, DEFAULT, s.note) WHEN NOT MATCHED THEN INSERT DEFAULT VALUES`,
  );
  const found = values(flow!);
  assert.deepEqual(found["id"], {
    _tag: "Case",
    branches: [
      {
        // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
        then: { _tag: "Column", ...source("id") },
        when: when(source("id"), source("n"), target("id")),
      },
    ],
    else: { _tag: "Null" },
  });
  // Both branches store the default, so there is nothing to choose.
  assert.equal(found["qty"]!._tag, "Literal");
});

test("OVERRIDING USER VALUE ignores what is supplied for an identity column", () => {
  const structure = `CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY, qty integer);
CREATE TABLE s (id integer, n integer);`;
  const [flow] = flows(
    `${on} WHEN NOT MATCHED THEN INSERT OVERRIDING USER VALUE VALUES (s.id, s.n)`,
    structure,
  );
  assert.equal(values(flow!)["id"]!._tag, "Convert");
  assert.deepEqual(values(flow!)["qty"], { _tag: "Column", ...source("n") });
});

test("a source that may multiply keeps that shape for the inserted rows", () => {
  const [flow] = flows(
    "MERGE INTO t USING s JOIN s AS o ON s.id = o.id ON t.id = s.id WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id)",
  );
  assert.deepEqual(flow!.rows.shape, { _tag: "MayMultiply" });
});

test("a mixed MERGE gives update, delete and insert in one disjoint group", () => {
  const sql = `${on} WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id) WHEN MATCHED AND s.n = 0 THEN DELETE WHEN MATCHED THEN UPDATE SET qty = s.n`;
  const found = flows(sql);
  assert.deepEqual(
    found.map((flow) => [flow.write, flow.disjointGroup, flow.statement, flow.costs]),
    [
      ["update", 0, 2, undefined],
      ["delete", 0, 2, undefined],
      ["insert", 0, 2, undefined],
    ],
  );
  const { kind, overwrites, reads, writes } = use(sql);
  assert.deepEqual(
    { kind, overwrites, reads, writes },
    {
      kind: "delete",
      overwrites: ["qty"],
      reads: { columns: [target("id"), source("id"), source("n")], tables: [s, t] },
      writes: { columns: [target("id"), target("qty")], tables: [t] },
    },
  );
});

test("INSERT lists that name different columns refuse instead of crashing the flows", () => {
  const refused = (sql: string, structure?: string) => {
    const error = Effect.runSync(
      Effect.flip(Effect.flatMap(parsed(sql, structure), (ast) => dialect.toDataFlow!(ast))),
    ) as SchemaDiffError;
    const schema = Effect.runSync(
      Effect.flip(Effect.flatMap(parsed(sql, structure), (ast) => dialect.toDatabaseSchema(ast))),
    ) as SchemaDiffError;
    assert.deepEqual(
      error.diagnostics.map((item) => item.code),
      schema.diagnostics.map((item) => item.code),
      sql,
    );
    return error.diagnostics.map((item) => item.code);
  };
  assert.deepEqual(
    refused(
      `${on} WHEN NOT MATCHED AND s.n > 0 THEN INSERT (zz) VALUES (1) WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id)`,
    ),
    ["UndeclaredColumn"],
  );
  assert.deepEqual(
    refused(
      "MERGE INTO nope USING s ON nope.id = s.id WHEN NOT MATCHED AND s.n > 0 THEN INSERT (a) VALUES (1) WHEN NOT MATCHED THEN INSERT (b) VALUES (2)",
    ),
    ["UndeclaredTable"],
  );
});

test("DO NOTHING gives no flow", () => {
  assert.deepEqual(
    flows(`${on} WHEN MATCHED THEN DO NOTHING WHEN NOT MATCHED THEN DO NOTHING`),
    [],
  );
});

test("triggers and foreign-key actions are those of the corresponding writes", () => {
  const structure = `${mergeStructure}
CREATE TABLE child (t integer REFERENCES t ON DELETE CASCADE);
CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
CREATE TRIGGER i AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();`;
  const found = flows(
    `${on} WHEN MATCHED THEN DELETE WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id)`,
    structure,
  );
  assert.deepEqual(
    found.map((flow) => [flow.write, flow.sideWrites, flow.costs?.map((item) => item._tag)]),
    [
      ["delete", [{ name: "child", schema: "public" }], undefined],
      ["insert", "every table", ["TriggersFire"]],
    ],
  );
});

test("a MERGE into an updatable view writes its base table", () => {
  const structure = `${mergeStructure}
CREATE VIEW v AS SELECT id AS key, note AS label FROM t WHERE own > 0;`;
  const sql =
    "MERGE INTO v USING s ON v.key = s.id WHEN MATCHED THEN UPDATE SET label = s.note WHEN NOT MATCHED THEN INSERT VALUES (s.id, s.note)";
  const [update, insert] = flows(sql, structure);
  assert.deepEqual(update!.target, t);
  assert.deepEqual(Object.keys(values(update!)), ["note"]);
  assert.deepEqual(values(insert!)["id"], { _tag: "Column", ...source("id") });
  assert.deepEqual(values(insert!)["note"], { _tag: "Column", ...source("note") });
  assert.equal(update!.rows.shape._tag, "Filtered");
  assert.deepEqual(use(sql, structure).overwrites, ["note"]);
});

test("a view with INSTEAD OF triggers for every action is written by them", () => {
  const structure = `${mergeStructure}
CREATE VIEW v AS SELECT count(*) AS id FROM t;
CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
CREATE TRIGGER d INSTEAD OF DELETE ON v FOR EACH ROW EXECUTE FUNCTION f();
CREATE TRIGGER u INSTEAD OF UPDATE ON v FOR EACH ROW EXECUTE FUNCTION f();`;
  const found = flows(
    "MERGE INTO v USING s ON v.id = s.id WHEN MATCHED AND s.n = 0 THEN DELETE WHEN MATCHED THEN UPDATE SET id = 1",
    structure,
  );
  assert.deepEqual(
    found.map((flow) => [flow.write, flow.target, flow.sideWrites, flow.disjointGroup]),
    [
      ["update", undefined, "every table", 0],
      ["delete", undefined, "every table", 0],
    ],
  );
});
