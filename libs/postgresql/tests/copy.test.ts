// `COPY … TO` in replay and data flows, and the option checks of both directions (ADR 0075
// Decisions 8.3 and 8.4, planner decisions C3, C4 and C7 of PGS-05).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { referenceAt } from "@uncutsql/core";
import type { DataFlow, DataStatementUse } from "@uncutsql/core";

import { dialect, languageService } from "../src/index.ts";
import {
  accepted,
  freezeAccepted,
  freezeRefusals,
  fromAccepted,
  fromRefusals,
  optionRefusals,
  queryRefusals,
  readerRefusals,
  relationRefusals,
  setup,
} from "./copy-scripts.ts";
import type { Refused } from "./copy-scripts.ts";
import { replayedScript } from "./native/session-settings.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const script = (statements: readonly string[]) => `${statements.join(";\n")};`;

const refusedAs = async (refusals: readonly Refused[]) => {
  for (const { code, message, script: statements } of refusals) {
    const [found] = await replayedScript(statements);
    assert.deepEqual(
      { code: found?.code, message: found?.message },
      { code, message },
      statements.at(-1),
    );
  }
};

test("COPY TO refuses the relations and column lists PostgreSQL refuses", () =>
  refusedAs(relationRefusals));

test("COPY refuses the options PostgreSQL refuses, in both directions", () =>
  refusedAs(optionRefusals));

test("COPY (query) TO refuses what PostgreSQL refuses of its query", () =>
  refusedAs(queryRefusals));

test("the readers of a statement see the query COPY runs", () => refusedAs(readerRefusals));

test("COPY TO is accepted", async () => {
  for (const statements of accepted) {
    assert.deepEqual(await replayedScript(statements), [], statements.at(-1));
  }
});

test("COPY FROM refuses what PostgreSQL refuses", () => refusedAs(fromRefusals));

test("COPY FREEZE needs a table created or truncated in the subtransaction", async () => {
  await refusedAs(freezeRefusals);
  for (const statements of freezeAccepted) {
    assert.deepEqual(await replayedScript(statements), [], statements.join("; "));
  }
});

test("COPY FROM is accepted", async () => {
  for (const statements of fromAccepted) {
    assert.deepEqual(await replayedScript(statements), [], statements.join("; "));
  }
});

const inserts = (statements: readonly string[]) =>
  flowsAt(statements).map((flow) => {
    assert.equal(flow._tag, "DataFlow");
    return flow as DataFlow;
  });
const opaqueValue = { _tag: "Opaque", reads: [] };
const names = (flows: readonly DataFlow[]) => flows.map((flow) => flow.target?.name);
const valuesOf = (flow: DataFlow) =>
  Object.fromEntries(flow.assignments.map(({ column, value }) => [column, value]));

test("COPY FROM is an insert of unknown values and rows", () => {
  const table =
    "CREATE TABLE u (i integer GENERATED ALWAYS AS IDENTITY, a integer, d integer DEFAULT 7, g integer GENERATED ALWAYS AS (a) STORED)";
  const [flow, ...others] = inserts([table, "COPY u (i, a) FROM STDIN"]);
  assert.deepEqual(others, []);
  assert.equal(flow!.write, "insert");
  assert.equal(flow!.mayAbort, true);
  assert.deepEqual(flow!.reads, []);
  assert.deepEqual(flow!.rows, { shape: { _tag: "Opaque" }, sources: [] });
  const [inserted] = inserts([table, "INSERT INTO u (a) VALUES (1)"]);
  assert.deepEqual(valuesOf(flow!), {
    a: opaqueValue,
    d: valuesOf(inserted!)["d"],
    i: opaqueValue,
  });
  assert.deepEqual(Object.keys(valuesOf(inserts([table, "COPY u FROM STDIN"])[0]!)), [
    "i",
    "a",
    "d",
  ]);
});

test("COPY FROM reads what its WHERE reads", () => {
  const [flow] = inserts([...setup, "COPY t (a) FROM STDIN WHERE b <> ''"]);
  assert.deepEqual(flow!.reads, [{ column: "b", table: { name: "t", schema: "public" } }]);
  assert.deepEqual(flow!.rows.shape, { _tag: "Opaque" });
});

test("COPY FROM fires triggers, routes partitions and applies no rule", () => {
  const fn = "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end'";
  const trigger = (on: string, when: string) =>
    `CREATE TRIGGER x ${when} INSERT ON ${on} FOR EACH ROW EXECUTE FUNCTION f()`;
  const [fired] = inserts([...setup, fn, trigger("t", "AFTER"), "COPY t FROM STDIN"]);
  assert.equal(fired!.sideWrites, "every table");

  const partitions = [
    "CREATE TABLE p (a integer) PARTITION BY RANGE (a)",
    "CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10)",
    "CREATE TABLE p2 PARTITION OF p FOR VALUES FROM (10) TO (20)",
  ];
  assert.deepEqual(names(inserts([...partitions, "COPY p FROM STDIN"])), ["p1", "p2"]);

  const parent = ["CREATE TABLE h (a integer)", "CREATE TABLE k () INHERITS (h)"];
  assert.deepEqual(names(inserts([...parent, "COPY h FROM STDIN"])), ["h"]);

  const view = [...setup, "CREATE VIEW v AS SELECT a FROM t", fn, trigger("v", "INSTEAD OF")];
  const [through] = inserts([...view, "COPY v FROM STDIN"]);
  assert.equal(through!.write, "insert");
  assert.deepEqual(through!.assignments, []);
  assert.equal(through!.sideWrites, "every table");

  const rule = [
    ...setup,
    "CREATE TABLE u (a integer)",
    "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO u VALUES (new.a)",
  ];
  assert.deepEqual(names(inserts([...rule, "COPY t FROM STDIN"])), ["t"]);
});

test("COPY FROM gives the data facts of an insert with a column list", () => {
  const uses: DataStatementUse[] = [];
  Effect.runSync(
    dialect.toDatabaseSchema(
      parse(script([...setup, "COPY t (a) FROM STDIN WHERE b <> ''"])),
      "after",
      { onDataStatement: (use) => uses.push(use) },
    ),
  );
  const use = uses.at(-1)!;
  assert.equal(use.kind, "insert");
  assert.equal(use.target?.name, "t");
  assert.deepEqual(use.writes !== "every table" && use.writes.columns.map((item) => item.column), [
    "a",
  ]);
});

test("the language service resolves the columns of COPY FROM", () => {
  const source = "CREATE TABLE t (a int, b text);\nCOPY t (a) FROM STDIN WHERE t.b <> '';";
  const analysis = languageService.analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  const columns = analysis.declarations.slice(1);
  for (const [text, column] of [
    ["a)", columns[0]!],
    ["b <>", columns[1]!],
  ] as const) {
    assert.equal(referenceAt(analysis, source.lastIndexOf(text))?.key, column.key, text);
  }
  for (const text of ["(a", "t.b "]) {
    const at = source.lastIndexOf(text) + text.trim().length;
    const completion = languageService.complete!(source, at);
    assert.equal(completion?.expected, "column", text);
    assert.equal(completion.scope, analysis.declarations[0]!.key, text);
  }
});

const flowsAt = (statements: readonly string[]) =>
  Effect.runSync(dialect.toDataFlow!(parse(script(statements))))
    .filter((flow) => flow.statement === statements.length - 1)
    .map(({ statement: _, ...flow }) => flow);

test("COPY TO has the flows of the statement it runs", () => {
  const same = (copy: string, run: string, before: readonly string[] = setup) => {
    const flows = flowsAt([...before, copy]);
    assert.notEqual(flows.length, 0, copy);
    assert.deepEqual(flows, flowsAt([...before, run]), copy);
  };
  same("COPY t TO STDOUT", "SELECT a, b FROM ONLY t");
  same("COPY t (b) TO STDOUT", "SELECT b FROM ONLY t");
  same("COPY (SELECT a FROM t) TO STDOUT", "SELECT a FROM t");
  same(
    "COPY (DELETE FROM t WHERE a > 0 RETURNING a) TO STDOUT",
    "DELETE FROM t WHERE a > 0 RETURNING a",
  );
  const inherited = ["CREATE TABLE h (a integer)", "CREATE TABLE k () INHERITS (h)"];
  same("COPY h TO STDOUT", "SELECT a FROM ONLY h", inherited);
  const secured = [...setup, "ALTER TABLE t ENABLE ROW LEVEL SECURITY"];
  same("COPY t TO STDOUT", "SELECT a, b FROM ONLY t", secured);
});

test("COPY (DELETE …) TO gives the data facts of its DELETE", () => {
  const facts = (statement: string) => {
    const uses: DataStatementUse[] = [];
    Effect.runSync(
      dialect.toDatabaseSchema(parse(script([...setup, statement])), "after", {
        onDataStatement: (use) => uses.push(use),
      }),
    );
    const { print: _, ...use } = uses.at(-1)!;
    return use;
  };
  const query = "DELETE FROM t WHERE a > 0 RETURNING a";
  assert.deepEqual(facts(`COPY (${query}) TO STDOUT`), facts(query));
});

test("a set_config in the query of COPY sets the setting", async () => {
  const before = ["CREATE SCHEMA s", "CREATE TABLE s.u (a integer)"];
  const set = "COPY (SELECT set_config('search_path', 's', false)) TO STDOUT";
  assert.deepEqual(await replayedScript([...before, set, "SELECT a FROM u"]), []);
  assert.equal((await replayedScript([...before, "SELECT a FROM u"])).length, 1);
});

test("COPY (query) TO uses the enum labels of its query", async () => {
  const found = await replayedScript([
    "CREATE TYPE e AS ENUM ('a')",
    "CREATE TABLE u (v e)",
    "BEGIN",
    "ALTER TYPE e ADD VALUE 'b'",
    "COPY (INSERT INTO u VALUES ('b') RETURNING v) TO STDOUT",
    "COMMIT",
  ]);
  assert.equal(found[0]?.code, "NewEnumValueUsed");
});

test("COPY from a temporary table stops PREPARE TRANSACTION", async () => {
  const found = await replayedScript([
    "CREATE TEMPORARY TABLE x (a integer)",
    "BEGIN",
    "COPY x TO STDOUT",
    "PREPARE TRANSACTION 'g'",
  ]);
  assert.equal(
    found[0]?.message,
    "cannot PREPARE a transaction that has operated on temporary objects",
  );
});

test("the language service resolves the names of COPY TO", () => {
  for (const copy of ["COPY t TO STDOUT", "COPY (SELECT a FROM t) TO STDOUT"]) {
    const source = `CREATE TABLE t (a int);\n${copy};`;
    const analysis = languageService.analyze(source);
    const at = source.lastIndexOf("t", source.indexOf(" TO "));
    assert.equal(referenceAt(analysis, at)?.key, analysis.declarations[0]!.key, copy);
    assert.deepEqual(analysis.diagnostics, [], copy);
  }
});
