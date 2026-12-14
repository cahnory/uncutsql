// Clones of foreign keys and row triggers on partitions, and trigger states on partition trees (ADR 0056 Decisions 5.8
// and 8.4, PGT-08-7): what PARTITION OF, ATTACH, DETACH, ADD CONSTRAINT, CREATE TRIGGER and ENABLE | DISABLE TRIGGER do to
// the clones, the refusals, the data flow and the write-back. `tests/native/partition-clones.ts` compares the same cases
// with PostgreSQL 18.7.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, DatabaseTable, DatabaseTrigger, DataFlow } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { forms, refusals, target, tree, trigger } from "./fixtures/partition-clone-cases.ts";

const documentCodec = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const modelFor = (sql: string): DatabaseSchema => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${Result.isFailure(result) ? JSON.stringify(result.failure) : ""}`,
  );
  return result.success;
};

const tableOf = (sql: string, name: string): DatabaseTable => {
  const found = modelFor(sql).tables.find((item) => item.name === name);
  assert.ok(found, `${name} in ${sql}`);
  return found;
};

const failures = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  const { diagnostics } = result.failure as {
    diagnostics?: readonly { code: string; message: string }[];
  };
  assert.ok(diagnostics, `${sql} does not parse: ${JSON.stringify(result.failure)}`);
  return diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

const written = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), documentCodec.encode),
  );

/** The foreign keys of a table as `name -> properties`. */
const foreignKeys = (table: DatabaseTable) =>
  Object.fromEntries(
    [...table.columns.flatMap((column) => column.constraints), ...table.constraints]
      .filter((item) => item.kind === "ForeignKey" || item.kind === "References")
      .map((item) => [
        String(item.properties["name"] ?? "derived"),
        item.properties as Record<string, unknown>,
      ]),
  );

const triggersOf = (sql: string, table: string): readonly DatabaseTrigger[] =>
  (modelFor(sql).triggers ?? []).filter((item) => item.target.name === table);

for (const [name, sql] of forms) {
  test(`${name} replays`, () => {
    modelFor(sql);
  });
}

for (const [name, sql, expected] of refusals) {
  test(`${name} is refused with PostgreSQL's message`, () => {
    const found = failures(sql).at(-1)!;
    const [, code, message] = /^(\w+): .*?\b(?:public|pg_temp)\.\w+[^:]*: (.*)$/.exec(expected)!;
    assert.ok(found.startsWith(`${code}: `), `${found} is not ${expected}`);
    assert.ok(found.includes(message!), `${found} is not ${expected}`);
  });
}

test("a foreign key of a partitioned table is cloned to each partition with its name and no local mark", () => {
  for (const name of ["p1", "p2", "p2a"]) {
    const clones = foreignKeys(tableOf(tree, name));
    assert.deepEqual(Object.keys(clones), ["p_r"], name);
    assert.equal(clones["p_r"]!["inherited"], 1, name);
    assert.equal(clones["p_r"]!["local"], undefined, name);
    assert.equal(clones["p_r"]!["table"], "r", name);
  }
  assert.equal(foreignKeys(tableOf(tree, "p"))["p_r"]!["inherited"], undefined);
});

test("a foreign key that references a partitioned table gets one constraint per partition", () => {
  const sql = `${target}CREATE TABLE c (a integer PRIMARY KEY, q integer CONSTRAINT c_q REFERENCES q (a) ON DELETE CASCADE)`;
  const keys = foreignKeys(tableOf(sql, "c"));
  assert.deepEqual(Object.keys(keys), ["c_q", "c_q_1", "c_q_2", "c_q_3"]);
  assert.deepEqual(
    ["c_q", "c_q_1", "c_q_2", "c_q_3"].map((name) => keys[name]!["table"]),
    ["q", "q1", "q2", "q2a"],
  );
  assert.deepEqual(
    ["c_q_1", "c_q_2", "c_q_3"].map((name) => keys[name]!["inherited"]),
    [1, 1, 1],
  );
  assert.equal(keys["c_q_1"]!["onDelete"], "CASCADE");
});

test("a partition added or detached later adds or removes its constraint", () => {
  const base = `${target}CREATE TABLE c (a integer PRIMARY KEY, q integer CONSTRAINT c_q REFERENCES q (a));`;
  const added = foreignKeys(
    tableOf(`${base} CREATE TABLE q3 PARTITION OF q FOR VALUES FROM (20) TO (30)`, "c"),
  );
  assert.equal(added["c_q_4"]!["table"], "q3");
  const detached = foreignKeys(tableOf(`${base} ALTER TABLE q DETACH PARTITION q2`, "c"));
  assert.deepEqual(Object.keys(detached), ["c_q", "c_q_1"]);
});

test("DETACH keeps a foreign key clone as the table's own, with its check state", () => {
  const sql = `${tree}ALTER TABLE p2 DISABLE TRIGGER ALL; ALTER TABLE p DETACH PARTITION p2`;
  const key = foreignKeys(tableOf(sql, "p2"))["p_r"]!;
  assert.equal(key["inherited"], undefined);
  assert.equal(key["checkTriggers"], "disabled");
  // The sub-partition still has its clone, of the key that is now the table's.
  assert.equal(foreignKeys(tableOf(sql, "p2a"))["p_r"]!["inherited"], 1);
});

test("ATTACH adopts an equal foreign key and keeps its name", () => {
  const sql = `${tree}CREATE TABLE p3 (a integer, r integer, CONSTRAINT own FOREIGN KEY (r) REFERENCES r (id)); ALTER TABLE p ATTACH PARTITION p3 FOR VALUES FROM (20) TO (30)`;
  const keys = foreignKeys(tableOf(sql, "p3"));
  assert.deepEqual(Object.keys(keys), ["own"]);
  assert.equal(keys["own"]!["inherited"], 1);
  assert.equal(keys["own"]!["local"], undefined);
});

test("TRIGGER ALL on a partition sets the check side of its clones and not its parent's", () => {
  const sql = `${tree}ALTER TABLE p2 DISABLE TRIGGER ALL`;
  assert.equal(foreignKeys(tableOf(sql, "p2"))["p_r"]!["checkTriggers"], "disabled");
  assert.equal(foreignKeys(tableOf(sql, "p2a"))["p_r"]!["checkTriggers"], "disabled");
  assert.equal(foreignKeys(tableOf(sql, "p"))["p_r"]!["checkTriggers"], undefined);
  assert.equal(foreignKeys(tableOf(sql, "p1"))["p_r"]!["checkTriggers"], undefined);
});

test("TRIGGER ALL on a referenced partition sets the action side of its constraint", () => {
  const sql = `${target}CREATE TABLE c (a integer PRIMARY KEY, q integer CONSTRAINT c_q REFERENCES q (a)); ALTER TABLE q2 DISABLE TRIGGER ALL`;
  const keys = foreignKeys(tableOf(sql, "c"));
  assert.equal(keys["c_q_2"]!["actionTriggers"], "disabled");
  assert.equal(keys["c_q_3"]!["actionTriggers"], "disabled");
  assert.equal(keys["c_q"]!["actionTriggers"], undefined);
  assert.equal(keys["c_q_1"]!["actionTriggers"], undefined);
});

test("ONLY keeps the states of the clones", () => {
  const sql = `${trigger}CREATE TRIGGER r AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f(); ALTER TABLE ONLY t DISABLE TRIGGER r`;
  assert.equal((triggersOf(sql, "t")[0]!.definition as { enabled?: string }).enabled, "disabled");
  assert.equal((triggersOf(sql, "t1")[0]!.definition as { enabled?: string }).enabled, undefined);
});

test("a row trigger is cloned, a statement trigger is not, and a clone holds the state of its parent", () => {
  const sql = `${trigger}CREATE TRIGGER r AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f(); CREATE TRIGGER s AFTER INSERT ON t FOR EACH STATEMENT EXECUTE FUNCTION f(); ALTER TABLE t DISABLE TRIGGER r; CREATE TABLE t3 PARTITION OF t FOR VALUES FROM (20) TO (30)`;
  for (const name of ["t1", "t2", "t2a", "t3"]) {
    const found = triggersOf(sql, name);
    assert.deepEqual(
      found.map((item) => item.name),
      ["r"],
      name,
    );
    assert.deepEqual(found[0]!.definition, {
      ...(triggersOf(sql, "t")[0]!.definition as object),
      inherited: true,
    });
  }
});

test("DETACH drops the cloned triggers and keeps the table's own", () => {
  const sql = `${trigger}CREATE TRIGGER r AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f(); CREATE TRIGGER own AFTER INSERT ON t2 FOR EACH ROW EXECUTE FUNCTION f(); ALTER TABLE t DETACH PARTITION t2`;
  assert.deepEqual(
    triggersOf(sql, "t2").map((item) => item.name),
    ["own"],
  );
  // The clone of the dropped trigger goes with it, the clone of the table's own stays.
  assert.deepEqual(
    triggersOf(sql, "t2a").map((item) => item.name),
    ["own"],
  );
});

test("the write-back writes the key and the trigger of the parent, never a clone", () => {
  const sql = `${tree}CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$; CREATE TRIGGER r AFTER INSERT ON p FOR EACH ROW EXECUTE FUNCTION f(); ALTER TABLE p DISABLE TRIGGER r; ALTER TABLE p2 DISABLE TRIGGER ALL`;
  const model = modelFor(sql);
  const text = written(model);
  assert.equal(text.match(/FOREIGN KEY/g)?.length, 1, text);
  assert.equal(text.match(/CREATE TRIGGER/g)?.length, 1, text);
  assert.deepEqual(modelFor(text), model, text);
});

test("the write-back of a referenced partitioned table writes the key only", () => {
  const sql = `${target}CREATE TABLE c (a integer PRIMARY KEY, q integer CONSTRAINT c_q REFERENCES q (a)); ALTER TABLE q1 DISABLE TRIGGER ALL`;
  const model = modelFor(sql);
  const text = written(model);
  assert.equal(text.match(/REFERENCES/g)?.length, 1, text);
  assert.deepEqual(modelFor(text), model, text);
});

// Data flow.

const flows = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)));
/** The side writes of each flow of the data statement, one per leaf partition it writes. */
const sideWrites = (sql: string) => {
  const found = flows(sql).filter((item): item is DataFlow => item._tag === "DataFlow");
  assert.ok(found.length > 0, sql);
  const all = new Set(found.map((item) => JSON.stringify(item.sideWrites)));
  assert.equal(all.size, 1, `${sql}: ${[...all].join(" and ")}`);
  return [...all][0]!;
};
const cascade = `${target}CREATE TABLE c (a integer PRIMARY KEY, q integer REFERENCES q (a) ON DELETE CASCADE); `;

test("a delete on a partition fires the cascade of a key that references the partitioned table", () => {
  assert.equal(sideWrites(`${cascade}DELETE FROM q1`), '[{"name":"c","schema":"public"}]');
  assert.equal(sideWrites(`${cascade}DELETE FROM q2a`), '[{"name":"c","schema":"public"}]');
  assert.equal(sideWrites(`${cascade}DELETE FROM q`), '[{"name":"c","schema":"public"}]');
});

test("a disabled trigger on a partition gives no cascade, a disabled clone trigger no side write", () => {
  assert.equal(sideWrites(`${cascade}ALTER TABLE q1 DISABLE TRIGGER ALL; DELETE FROM q1`), "[]");
  assert.equal(
    sideWrites(`${cascade}ALTER TABLE q1 DISABLE TRIGGER ALL; DELETE FROM q2a`),
    '[{"name":"c","schema":"public"}]',
  );
  const log = `${trigger}CREATE TABLE audit (id integer); CREATE FUNCTION g() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO audit VALUES (1); RETURN NEW; END $$; CREATE TRIGGER log AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION g(); `;
  assert.equal(sideWrites(`${log}INSERT INTO t1 (a) VALUES (1)`), JSON.stringify("every table"));
  assert.equal(
    sideWrites(`${log}ALTER TABLE t1 DISABLE TRIGGER log; INSERT INTO t1 (a) VALUES (1)`),
    "[]",
  );
  assert.equal(
    sideWrites(`${log}ALTER TABLE t1 DISABLE TRIGGER log; INSERT INTO t2a (a) VALUES (11)`),
    JSON.stringify("every table"),
  );
});

test("a clone of a key on a partition runs no action: the key it comes from does", () => {
  const sql = `CREATE TABLE r (id integer PRIMARY KEY); CREATE TABLE p (a integer, r integer REFERENCES r (id) ON DELETE CASCADE) PARTITION BY RANGE (a); CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10); `;
  assert.equal(sideWrites(`${sql}DELETE FROM r`), '[{"name":"p","schema":"public"}]');
  assert.equal(sideWrites(`${sql}ALTER TABLE r DISABLE TRIGGER ALL; DELETE FROM r`), "[]");
});
