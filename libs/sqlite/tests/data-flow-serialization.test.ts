import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { dialect } from "../src/index.ts";

const flows = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)));

/**
 * Characterization for the MYF-05 move of the shared `opaque` helper to @uncutsql/core (ADR 0065
 * Decision 2.5): the exact serialized flow of each statement that lowers through it, pinned before
 * the move. Both call forms are covered: the sites that pass reads and the no-argument `opaque()`
 * of an omitted INTEGER PRIMARY KEY of a WITHOUT ROWID table. A change to any of these bytes is a
 * behavior change.
 */

test("an unmodeled value is an Opaque value reading nothing", () => {
  const flow = flows("CREATE TABLE t (a);\nINSERT INTO t (a) VALUES (random())").at(-1)!;
  assert.equal(
    JSON.stringify(flow),
    '{"mayAbort":true,"reads":[],"sideWrites":[],"_tag":"DataFlow","assignments":[{"column":"a","value":{"_tag":"Opaque","reads":[]}}],"domains":{"reads":[],"table":{"identity":{"catalog":"main","name":"t"},"name":"t","columns":[{"constraints":[],"dataType":null,"key":"a","name":"a"}],"constraints":[],"options":{}},"targets":[{"accepts":{"nullable":true,"values":"anything"},"column":"a"}]},"rows":{"shape":{"_tag":"Total"},"sources":[]},"target":{"catalog":"main","name":"t"},"write":"insert","statement":1}',
  );
});

test("a generated column's content is Opaque, reading the other columns", () => {
  const flow = flows(
    "CREATE TABLE t (a INTEGER, c INTEGER GENERATED ALWAYS AS (a + 1) VIRTUAL)",
  ).at(-1)!;
  assert.equal(
    JSON.stringify(flow),
    '{"_tag":"StructureFlow","steps":[{"_tag":"TableCreated","columns":[{"column":"a","content":{"_tag":"Null"}},{"column":"c","content":{"_tag":"Opaque","reads":[{"column":"a","table":{"catalog":"main","name":"t"}}]},"generated":{"reads":["a"]}}],"table":{"catalog":"main","name":"t"}}],"costs":[{"_tag":"Lock","blocks":"writes","mode":"write"}],"statement":0}',
  );
});

test("a modeled update serializes exactly, condition and domains included", () => {
  const flow = flows(
    "CREATE TABLE t (id INTEGER PRIMARY KEY, a);\nUPDATE t SET a = 'z' WHERE id = 1",
  ).at(-1)!;
  assert.equal(
    JSON.stringify(flow),
    '{"mayAbort":true,"reads":[{"column":"id","table":{"catalog":"main","name":"t"}}],"sideWrites":[],"_tag":"DataFlow","assignments":[{"column":"a","value":{"_tag":"Literal","domain":{"kind":"text","values":["z"],"class":"sqlite:non-numeric"},"value":"z"}}],"defaults":[],"domains":{"reads":[{"column":{"column":"id","table":{"catalog":"main","name":"t"}},"holds":{"null":"never","values":[{"kind":"integer","maximum":"9223372036854775807","minimum":"-9223372036854775808","precision":{"digits":64,"radix":2}}]}}],"table":{"identity":{"catalog":"main","name":"t"},"name":"t","columns":[{"constraints":[{"kind":"PrimaryKey","properties":{}}],"dataType":"INTEGER","key":"id","name":"id"},{"constraints":[],"dataType":null,"key":"a","name":"a"}],"constraints":[],"options":{}},"targets":[{"accepts":{"nullable":false,"values":[{"kind":"integer"}]},"column":"id"},{"accepts":{"nullable":true,"values":"anything"},"column":"a"}]},"rows":{"shape":{"_tag":"Filtered","condition":{"_tag":"Compare","left":{"_tag":"Column","column":"id","table":{"catalog":"main","name":"t"}},"op":"=","right":{"_tag":"Literal","value":1}}},"sources":[{"catalog":"main","name":"t"}]},"target":{"catalog":"main","name":"t"},"write":"update","statement":1}',
  );
});

test("an omitted INTEGER PRIMARY KEY of a WITHOUT ROWID table is an Opaque value reading nothing, from the no-argument call", () => {
  const flow = flows(
    "CREATE TABLE t (id INTEGER PRIMARY KEY, a) WITHOUT ROWID;\nINSERT INTO t (a) VALUES (1)",
  ).at(-1)!;
  assert.equal(
    JSON.stringify(flow),
    '{"mayAbort":true,"reads":[],"sideWrites":[],"_tag":"DataFlow","assignments":[{"column":"a","value":{"_tag":"Literal","domain":{"kind":"integer","maximum":"1","minimum":"1"},"value":1}},{"column":"id","value":{"_tag":"Opaque","reads":[]}}],"domains":{"reads":[],"table":{"identity":{"catalog":"main","name":"t"},"name":"t","columns":[{"constraints":[{"kind":"PrimaryKey","properties":{}}],"dataType":"INTEGER","key":"id","name":"id"},{"constraints":[],"dataType":null,"key":"a","name":"a"}],"constraints":[],"options":{"sqlite:WITHOUT ROWID":true}},"targets":[{"accepts":{"nullable":false,"values":[{"kind":"integer"},{"kind":"real","nonFinite":["Infinity","-Infinity"]},{"class":"sqlite:non-numeric","kind":"text"},{"kind":"binary"}]},"column":"id"},{"accepts":{"nullable":true,"values":"anything"},"column":"a"}]},"rows":{"shape":{"_tag":"Total"},"sources":[]},"target":{"catalog":"main","name":"t"},"write":"insert","statement":1}',
  );
});
