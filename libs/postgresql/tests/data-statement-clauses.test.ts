// The INSERT, UPDATE and DELETE clauses of ADR 0054 Decisions 5.1 and 7: ON CONFLICT arbiters,
// WHERE CURRENT OF, and the reads, writes and flows of subscript and row-value SET.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DataFlow, DataStatementUse, SchemaDiffError } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { arbiters, arbiterSetup, refusedArbiters } from "./fixtures/arbiters.ts";
import { refusedReturned, returned, returningSetup } from "./fixtures/returning.ts";

const replay = (sql: string, found: DataStatementUse[] = []) =>
  Effect.runSync(
    Effect.result(
      Effect.flatMap(dialect.parse(sql), (ast) =>
        dialect.toDatabaseSchema(ast, "after", { onDataStatement: (use) => found.push(use) }),
      ),
    ),
  );

const diagnostics = (sql: string) => {
  const result = replay(sql);
  return Result.isFailure(result)
    ? (result.failure as SchemaDiffError).diagnostics.map((item) => [item.code, item.message])
    : [];
};

const upsert = (target: string) => `INSERT INTO t (a) VALUES (1) ON CONFLICT ${target} DO NOTHING`;

test("an ON CONFLICT target that names a declared key or unique index is accepted", () => {
  for (const target of arbiters) {
    assert.deepEqual(diagnostics(`${arbiterSetup}${upsert(target)};`), [], target);
  }
});

test("an ON CONFLICT target with no arbiter is refused as PostgreSQL refuses it", () => {
  for (const [target, code, message] of refusedArbiters) {
    assert.deepEqual(
      diagnostics(`${arbiterSetup}${upsert(target)};`),
      [[code, `INSERT INTO public.t: ${message}`]],
      target,
    );
  }
});

test("a predicate that is not the partial index's own is not decided, so it is accepted", () => {
  assert.deepEqual(diagnostics(`${arbiterSetup}${upsert("(d) WHERE d > 5")};`), []);
});

test("an alias replaces the table name", () => {
  const sql = (name: string) =>
    `${arbiterSetup}INSERT INTO t AS x (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET b = ${name}.b;`;
  assert.deepEqual(diagnostics(sql("x")), []);
  assert.notDeepEqual(diagnostics(sql("t")), []);
});

test("WHERE CURRENT OF is not modelled yet", () => {
  for (const [sql, verb] of [
    ["UPDATE t SET b = 'x' WHERE CURRENT OF c", "UPDATE public.t"],
    ["DELETE FROM t WHERE CURRENT OF c", "DELETE FROM public.t"],
  ] as const) {
    assert.deepEqual(diagnostics(`${arbiterSetup}${sql};`), [
      ["NotModelledYet", `${verb} … WHERE CURRENT OF: cursors are not supported yet`],
    ]);
  }
});

const schema = `CREATE TABLE t (id integer PRIMARY KEY, a integer[], b text, c integer DEFAULT 7);
CREATE TABLE s (id integer, v text);
`;
const t = { name: "t", schema: "public" };
const s = { name: "s", schema: "public" };
const column = (name: string, table = t) => ({ column: name, table });

const flow = (sql: string) => {
  const flows = Effect.runSync(
    Effect.flatMap(dialect.parse(`${schema}${sql};`), (ast) => dialect.toDataFlow!(ast)),
  );
  return flows.filter((item): item is DataFlow => item._tag === "DataFlow").at(-1)!;
};
const assignment = (found: DataFlow, name: string) =>
  found.assignments.find((item) => item.column === name)?.value;

test("a subscript assignment writes the whole column over its old value", () => {
  const found: DataStatementUse[] = [];
  replay(`${schema}UPDATE t SET a[c] = 1, a[2] = id;`, found);
  assert.deepEqual(found[0]!.overwrites, ["a"]);
  assert.deepEqual(found[0]!.writes, { columns: [column("a")], tables: [t] });
  const update = flow("UPDATE t SET a[c] = 1, a[2] = id");
  assert.deepEqual(update.assignments, [
    { column: "a", value: { _tag: "Opaque", reads: [column("a"), column("c"), column("id")] } },
  ]);
  assert.deepEqual(update.reads, [column("a"), column("c"), column("id")]);

  const insert = flow("INSERT INTO t (id, a[1]) VALUES (1, 5)");
  assert.deepEqual(assignment(insert, "a"), { _tag: "Opaque", reads: [] });

  const upserted = flow(
    "INSERT INTO t (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET a[1] = excluded.id",
  );
  assert.deepEqual(assignment(upserted, "a"), { _tag: "Opaque", reads: [column("a")] });
});

test("a row-value SET assigns each column its element", () => {
  const single = flow("UPDATE t SET b = 'x', c = DEFAULT");
  assert.deepEqual(flow("UPDATE t SET (b, c) = ('x', DEFAULT)").assignments, single.assignments);
  assert.deepEqual(flow("UPDATE t SET (b) = ROW ('x')").assignments, [single.assignments[0]]);

  const queried = flow("UPDATE t SET (b, c) = (SELECT v, 1 FROM s WHERE s.id = t.id)");
  const value = { _tag: "Opaque", reads: [column("id", s), column("v", s), column("id")] };
  assert.deepEqual(
    queried.assignments.map((item) => [item.column, item.value]),
    [
      ["b", value],
      ["c", value],
    ],
  );
});

test("a several-item FROM may multiply unless a key matches each row once", () => {
  assert.equal(flow("UPDATE t SET b = s.v FROM s, s AS r").rows.shape._tag, "MayMultiply");
  assert.equal(
    flow("DELETE FROM t USING s, s AS r WHERE s.id = t.id").rows.shape._tag,
    "MayMultiply",
  );
});

const use = (sql: string) => {
  const found: DataStatementUse[] = [];
  replay(`${schema}${sql};`, found);
  return found[0]!;
};

test("RETURNING sees the target, the FROM items and the old and new rows", () => {
  for (const accepted of returned) {
    assert.deepEqual(diagnostics(`${returningSetup}${accepted};`), [], accepted);
  }
});

test("RETURNING refuses unknown names and clashing aliases", () => {
  for (const [source, code] of refusedReturned) {
    assert.deepEqual(
      diagnostics(`${returningSetup}${source};`).map(([found]) => found),
      [code],
      source,
    );
  }
});

test("RETURNING adds reads of the target and no write", () => {
  for (const statement of [
    "INSERT INTO t (id) VALUES (1)",
    "INSERT INTO t (id) SELECT id FROM s UNION SELECT 2",
    "UPDATE t SET c = 1",
    "DELETE FROM t",
  ]) {
    const plain = use(statement);
    const returned = use(`${statement} RETURNING WITH (OLD AS o) o.b, new.c, a`);
    assert.deepEqual(returned.writes, plain.writes, statement);
    assert.deepEqual(returned.overwrites, plain.overwrites, statement);
    const before = flow(statement);
    const after = flow(`${statement} RETURNING WITH (OLD AS o) o.b, new.c, a`);
    // The domains of the columns read follow the reads; nothing else changes.
    const unread = ({ domains, ...found }: DataFlow) => ({
      ...found,
      domains: domains && { ...domains, reads: [] },
      reads: [],
    });
    assert.deepEqual(unread(after), unread(before), statement);
    const reads = after.reads as readonly { column: string; table: unknown }[];
    for (const name of ["a", "b", "c"]) {
      assert.ok(
        reads.some((item) => item.column === name),
        `${statement}: ${name}`,
      );
    }
  }
  assert.deepEqual(use("INSERT INTO t (id) VALUES (1) RETURNING b").reads, {
    columns: [column("b")],
    tables: [t],
  });
  assert.deepEqual(use("INSERT INTO t (id) VALUES (1) RETURNING 1").reads, {
    columns: [],
    tables: [],
  });
});
