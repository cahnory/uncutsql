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
 * of an unmodeled default content. A change to any of these bytes is a behavior change.
 */

test("an unmodeled assignment is an Opaque value reading the columns it uses", () => {
  const flow = flows("CREATE TABLE t (a text);\nUPDATE t SET a = md5(a)").at(-1)!;
  assert.equal(
    JSON.stringify(flow),
    '{"_tag":"DataFlow","assignments":[{"column":"a","value":{"_tag":"Opaque","reads":[{"column":"a","table":{"name":"t","schema":"public"}}]}}],"mayAbort":true,"reads":[{"column":"a","table":{"name":"t","schema":"public"}}],"sideWrites":[],"defaults":[],"rows":{"shape":{"_tag":"Total"},"sources":[{"name":"t","schema":"public"}]},"target":{"name":"t","schema":"public"},"write":"update","domains":{"table":{"columns":[{"constraints":[],"dataType":{"name":"text"},"key":"a","name":"a"}],"constraints":[],"identity":{"name":"t","schema":"public"},"name":"t","options":{}},"reads":[{"column":{"column":"a","table":{"name":"t","schema":"public"}},"holds":{"null":"maybe","values":[{"kind":"text"}]}}],"targets":[{"accepts":{"nullable":true,"values":[{"kind":"text"}]},"column":"a"}]},"statement":1}',
  );
});

test("an aggregate insert is an Opaque shape with an Opaque assignment reading nothing", () => {
  const flow = flows(
    "CREATE TABLE t (id integer);\nCREATE TABLE s (id integer);\nINSERT INTO t (id) SELECT count(*) FROM s",
  ).at(-1)!;
  assert.equal(
    JSON.stringify(flow),
    '{"_tag":"DataFlow","assignments":[{"column":"id","value":{"_tag":"Opaque","reads":[]}}],"mayAbort":true,"reads":[],"sideWrites":[],"rows":{"shape":{"_tag":"Opaque"},"sources":[{"name":"s","schema":"public"}]},"target":{"name":"t","schema":"public"},"write":"insert","domains":{"table":{"columns":[{"constraints":[],"dataType":{"name":"integer"},"key":"id","name":"id"}],"constraints":[],"identity":{"name":"t","schema":"public"},"name":"t","options":{}},"reads":[],"targets":[{"accepts":{"nullable":true,"values":[{"kind":"integer","maximum":"2147483647","minimum":"-2147483648","precision":{"digits":32,"radix":2}}]},"column":"id"}]},"statement":2}',
  );
});

test("a generated column's content is Opaque, reading the other columns", () => {
  const flow = flows(
    "CREATE TABLE t (b text, a text, g text GENERATED ALWAYS AS (a || b || a) STORED)",
  ).at(-1)!;
  assert.equal(
    JSON.stringify(flow),
    '{"_tag":"StructureFlow","steps":[{"_tag":"TableCreated","columns":[{"column":"b","content":{"_tag":"Null"}},{"column":"a","content":{"_tag":"Null"}},{"column":"g","content":{"_tag":"Opaque","reads":[{"column":"a","table":{"name":"t","schema":"public"}},{"column":"b","table":{"name":"t","schema":"public"}}]},"generated":{"reads":["a","b"]}}],"table":{"name":"t","schema":"public"}}],"statement":0}',
  );
});

test("an unmodeled default content is an Opaque value reading nothing, from the no-argument call", () => {
  const flow = flows("CREATE TABLE t (a text DEFAULT random());\nINSERT INTO t DEFAULT VALUES").at(
    -1,
  )!;
  assert.equal(
    JSON.stringify(flow),
    '{"_tag":"DataFlow","assignments":[{"column":"a","value":{"_tag":"Opaque","reads":[]}}],"mayAbort":true,"reads":[],"sideWrites":[],"rows":{"shape":{"_tag":"Total"},"sources":[]},"target":{"name":"t","schema":"public"},"write":"insert","domains":{"table":{"columns":[{"constraints":[{"kind":"Default","properties":{"expression":{"_tag":"FunctionCall","arguments":[],"name":"random"}}}],"dataType":{"name":"text"},"key":"a","name":"a"}],"constraints":[],"identity":{"name":"t","schema":"public"},"name":"t","options":{}},"reads":[],"targets":[{"accepts":{"nullable":true,"values":[{"kind":"text"}]},"column":"a"}]},"statement":1}',
  );
});
