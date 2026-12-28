// ADR 0075 Decision 5.5 (PGS-03-9): a value that follows a setting away from its start value has
// no domain, so no fit is proven from it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { taggedNodes } from "@uncutsql/core/utils";

import { dialect } from "../src/index.ts";
import { dependentForms, independentForms } from "./value-setting-forms.ts";

const flowsOf = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)));

/** What the last statement of `sql` writes into columns, without the statement positions. */
const written = (sql: string): readonly unknown[] => {
  const flow = flowsOf(sql).at(-1)!;
  return flow._tag === "DataFlow"
    ? flow.assignments
    : flow.steps.filter((step) => step._tag === "ColumnConverted");
};

/** The conversions that may fail or alter any value, and have no domain. */
const inexact = (value: unknown) =>
  taggedNodes(value, "Convert").filter(
    (node) => !("domain" in node) && node["failure"] === "garbage" && node["mayError"] === true,
  );

const script = ({ setup, write }: { setup: string; write: string }, set?: string) =>
  `${setup} ${set === undefined ? "" : `${set}; `}${write};`;

test("a value that follows a changed setting has no domain", () => {
  for (const form of dependentForms) {
    const plain = written(script(form));
    assert.deepEqual(inexact(plain), [], form.name);
    if (form.start !== undefined) {
      assert.deepEqual(written(script(form, form.start)), plain, form.name);
    }
    assert.ok(inexact(written(script(form, form.set))).length > 0, form.name);
  }
});

test("a value that follows no changed setting is unchanged", () => {
  for (const form of independentForms) {
    const plain = written(script(form));
    assert.ok(plain.length > 0, form.name);
    assert.deepEqual(written(script(form, form.set)), plain, form.name);
  }
});

test("a condition over a constant is stated under any setting", () => {
  const sql = (set: string) =>
    `CREATE TABLE t (d date); ${set} DELETE FROM t WHERE d = '2020-01-02';`;
  const rows = (text: string) => {
    const flow = flowsOf(text).at(-1)!;
    assert.equal(flow._tag, "DataFlow");
    return flow._tag === "DataFlow" ? flow.rows : undefined;
  };
  assert.deepEqual(rows(sql("SET DateStyle TO German;")), rows(sql("")));
});

test("ALTER COLUMN … TYPE … USING a conversion that follows a setting has no domain", () => {
  const sql = (set: string) =>
    `CREATE TABLE t (d date); ${set} ALTER TABLE t ALTER d TYPE text USING d::text;`;
  assert.deepEqual(inexact(written(sql(""))), []);
  assert.equal(inexact(written(sql("SET DateStyle TO German;"))).length, 1);
});

test("a literal default is read when it is stored, at a moment the insert does not know", () => {
  const table = "CREATE TABLE t (i int, v date DEFAULT '01/02/2020'::date);";
  const insert = "INSERT INTO t (i) VALUES (1);";
  assert.deepEqual(inexact(written(`${table} ${insert}`)), []);
  for (const sql of [
    `SET DateStyle TO SQL, DMY; ${table} RESET DateStyle; ${insert}`,
    `${table} SET DateStyle TO SQL, DMY; ${insert}`,
  ]) {
    assert.equal(inexact(written(sql)).length, 1, sql);
  }
  // The statement that adds the column is that moment.
  const [added] = flowsOf(
    `CREATE TABLE t (i int); SET DateStyle TO SQL, DMY; RESET DateStyle; ALTER TABLE t ADD v date DEFAULT '01/02/2020'::date;`,
  ).slice(-1);
  assert.deepEqual(inexact(added), []);
});
