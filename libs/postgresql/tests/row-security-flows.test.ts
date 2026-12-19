// ADR 0061 Decisions 12.2, 12.3 and 8.2 (PGO-10-3): the rows of a table with row security enabled
// are filtered by an OpaqueCondition over its policies' reads, in data flows and in fit checks.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { checkDataFlows } from "@uncutsql/core";
import type { Condition, DataFlow, StatementFlow } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { lastFlow } from "./fit-verdict.ts";

const base = `CREATE TABLE t (a int, b int, owner_name text);
CREATE TABLE s (a int, b int);
CREATE TABLE acl (owner_name text);
CREATE TABLE child (a int REFERENCES t (a) ON DELETE CASCADE);
CREATE VIEW v AS SELECT a, b FROM t;
`;

const secure = "ALTER TABLE t ENABLE ROW LEVEL SECURITY;\n";
const policies = `CREATE POLICY p_read ON t FOR SELECT USING (a > 0);
CREATE POLICY p_all ON t USING (owner_name IN (SELECT owner_name FROM acl)) WITH CHECK (b > 0);
`;

const flowsOf = (sql: string, prefix = base): readonly DataFlow[] =>
  (
    Effect.runSync(
      Effect.flatMap(dialect.parse(`${prefix}${sql};`), (ast) => dialect.toDataFlow!(ast)),
    ) as readonly StatementFlow[]
  ).filter((flow): flow is DataFlow => flow._tag === "DataFlow");

const last = (sql: string, prefix?: string): DataFlow => flowsOf(sql, prefix).at(-1)!;

const secured = `${base}${secure}${policies}`;
const reads = (flow: DataFlow) =>
  flow.reads === "every table"
    ? flow.reads
    : flow.reads.map((ref) => `${ref.table.name}.${ref.column}`);

/** The opaque conditions of a shape, with what they read. */
const opaques = (condition: Condition): readonly (readonly string[])[] =>
  condition._tag === "OpaqueCondition"
    ? [condition.reads.map((ref) => `${ref.table.name}.${ref.column}`)]
    : condition._tag === "And"
      ? condition.conditions.flatMap(opaques)
      : [];

test("a read of a secured table is filtered by the reads of its SELECT policies", () => {
  const flow = last("INSERT INTO s SELECT a, b FROM t", secured);
  assert.equal(flow.rows.shape._tag, "Filtered");
  const [condition] = opaques((flow.rows.shape as { condition: Condition }).condition);
  assert.deepEqual(condition, ["acl.owner_name", "t.a", "t.owner_name"]);
  // The policies' reads join the statement's.
  assert.ok((reads(flow) as string[]).includes("acl.owner_name"));
  assert.ok((reads(flow) as string[]).includes("t.b"));
});

test("a table without row security keeps its flows", () => {
  const plain = last("INSERT INTO s SELECT a, b FROM t", `${base}${policies.slice(0, 0)}`);
  assert.equal(plain.rows.shape._tag, "Total");
  // Policies alone do not enable row security.
  const disabled = last("INSERT INTO s SELECT a, b FROM t", `${base}${policies}`);
  assert.deepEqual({ ...disabled, statement: 0 }, { ...plain, statement: 0 });
});

test("default deny: no policy still filters, by a condition with no reads", () => {
  const flow = last("INSERT INTO s SELECT a, b FROM t", `${base}${secure}`);
  assert.deepEqual(flow.rows.shape, {
    _tag: "Filtered",
    condition: { _tag: "OpaqueCondition", reads: [] },
  });
});

test("the rows an UPDATE or DELETE matches follow the policies of its command", () => {
  const prefix = `${base}${secure}CREATE POLICY pu ON t FOR UPDATE USING (b < 10);
CREATE POLICY pd ON t FOR DELETE USING (a < 5);
CREATE POLICY ps ON t FOR SELECT USING (owner_name = 'x');
`;
  const update = last("UPDATE t SET b = 1", prefix);
  assert.equal(update.rows.shape._tag, "Filtered");
  // No column is read: only the UPDATE policy filters.
  assert.deepEqual(opaques((update.rows.shape as { condition: Condition }).condition), [["t.b"]]);
  const where = last("UPDATE t SET b = 1 WHERE a = 2", prefix);
  assert.deepEqual(
    opaques((where.rows.shape as { condition: Condition }).condition)
      .flat()
      .toSorted(),
    ["t.b", "t.owner_name"],
  );
  const deleted = last("DELETE FROM t WHERE a = 2", prefix);
  assert.deepEqual(
    opaques((deleted.rows.shape as { condition: Condition }).condition)
      .flat()
      .toSorted(),
    ["t.a", "t.owner_name"],
  );
  assert.equal(update.mayAbort, true);
});

test("MERGE sources and matched rows are filtered, writes may abort", () => {
  const flows = flowsOf(
    "MERGE INTO s USING t ON s.a = t.a WHEN MATCHED THEN UPDATE SET b = t.b WHEN NOT MATCHED THEN INSERT VALUES (t.a, t.b)",
    secured,
  );
  assert.ok(flows.length > 0);
  for (const flow of flows) {
    assert.equal(flow.mayAbort, true);
    assert.notEqual(flow.rows.shape._tag, "Total");
  }
  const secureTarget = flowsOf(
    "MERGE INTO t USING s ON t.a = s.a WHEN MATCHED THEN DELETE",
    secured,
  );
  assert.equal(secureTarget[0]!.rows.shape._tag, "Filtered");
});

test("a read through a view and a subquery is filtered", () => {
  assert.notEqual(last("INSERT INTO s SELECT a, b FROM v", secured).rows.shape._tag, "Total");
  const sub = last("UPDATE s SET b = 1 WHERE a IN (SELECT a FROM t)", secured);
  assert.ok((reads(sub) as string[]).includes("acl.owner_name"));
  const viaView = last("INSERT INTO s SELECT a, b FROM v", secured);
  assert.ok((reads(viaView) as string[]).includes("acl.owner_name"));
});

test("a volatile function in a policy gives every table", () => {
  const volatile = `${base}CREATE FUNCTION bump() RETURNS boolean LANGUAGE sql AS 'SELECT true' VOLATILE;
${secure}CREATE POLICY pv ON t FOR SELECT USING (bump());
`;
  assert.equal(last("INSERT INTO s SELECT a, b FROM t", volatile).sideWrites, "every table");
  assert.deepEqual(last("INSERT INTO s SELECT a, b FROM t", secured).sideWrites, []);
});

test("TRUNCATE and foreign-key actions are not filtered", () => {
  const truncate = last("TRUNCATE t CASCADE", secured);
  assert.deepEqual(truncate.rows.shape, { _tag: "Total" });
  const plain = flowsOf("DELETE FROM t WHERE a = 1", base).map((flow) => flow.target?.name);
  const withSecurity = flowsOf("DELETE FROM t WHERE a = 1", secured).map(
    (flow) => flow.target?.name,
  );
  assert.deepEqual(withSecurity, plain);
  // The rows of the child table, rewritten by the action, are not read through a policy.
  assert.equal(last("UPDATE child SET a = 1", secured).rows.shape._tag, "Total");
});

test("FORCE does not change the flows", () => {
  const forced = `${secured}ALTER TABLE t FORCE ROW LEVEL SECURITY;\n`;
  for (const sql of [
    "INSERT INTO s SELECT a, b FROM t",
    "UPDATE t SET b = 1 WHERE a = 2",
    "DELETE FROM t",
  ]) {
    const strip = (flows: readonly DataFlow[]) =>
      flows.map((flow) => ({ ...flow, domains: undefined, statement: 0 }));
    assert.deepEqual(strip(flowsOf(sql, forced)), strip(flowsOf(sql, secured)), sql);
  }
});

test("a fill UPDATE on a table with row security asks as one with an opaque WHERE", () => {
  const model = (sql: string) =>
    Effect.runSync(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));
  const table = "CREATE TABLE f (id integer PRIMARY KEY, v numeric(10,2), w numeric(6,2));";
  /** What core asks the dialect's fit guard: the rows the guard has to select. */
  const asked = (extra: string, where = "") => {
    const selects: string[] = [];
    const migration = `${table}${extra}\nUPDATE f SET w = v${where};`;
    checkDataFlows({
      after: model(migration),
      answers: [],
      fitGuard: (request) => {
        selects.push(`${request.select} ${request.rows.shape._tag}`);
        return { _tag: "NoGuardNeeded" };
      },
      flows: [lastFlow(migration)],
      schema: model(`${table}${extra}`),
      typeChange: dialect.typeChange,
    });
    return selects;
  };
  const plain = asked("");
  const secure = asked(" ALTER TABLE f ENABLE ROW LEVEL SECURITY;");
  assert.deepEqual(plain, ["all Total"]);
  assert.deepEqual(secure, asked("", " WHERE v ~ 'a' OR random() > 2"));
  assert.deepEqual(secure, ["none Filtered"]);
});
