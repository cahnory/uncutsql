import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  decodeTypeScriptApplicationSchema,
  typeScriptApplicationContract,
} from "@uncutsql/typescript";
import type { TypeScriptValueType } from "@uncutsql/typescript";

const string = { kind: "primitive", name: "string" } as const;
const schemaWith = (select: unknown, version: number = typeScriptApplicationContract.version) => ({
  contract: { ...typeScriptApplicationContract, version },
  diagnostics: [],
  namedTypes: [],
  relations: [
    {
      columns: [
        {
          identity: { key: "c", table: { name: "t" } },
          insert: { allowed: false },
          propertyName: "c",
          select,
          update: { allowed: false },
        },
      ],
      identity: { name: "t" },
      kind: "table",
      propertyName: "t",
      status: "mapped",
    },
  ],
});
const decode = (input: unknown) =>
  Effect.runSync(Effect.result(decodeTypeScriptApplicationSchema(input)));

const composite: TypeScriptValueType = {
  element: {
    kind: "union",
    members: [
      {
        kind: "object",
        properties: [
          { name: "key", value: string },
          {
            name: "value",
            value: {
              element: { kind: "union", members: [string, { kind: "null" }] },
              kind: "array",
            },
          },
          { name: "empty", value: { kind: "object", properties: [] } },
        ],
      },
      { kind: "null" },
    ],
  },
  kind: "array",
};

test("decodes nested arrays and objects recursively", () => {
  const result = decode(schemaWith(composite));
  assert.ok(Result.isSuccess(result));
  const [table] = result.success.relations;
  assert.ok(table?.status === "mapped");
  assert.deepEqual(table.columns[0]?.select, composite);
});

test("refuses repeated object property names at any depth", () => {
  const repeated = {
    kind: "object",
    properties: [
      { name: "a", value: string },
      { name: "a", value: { kind: "null" } },
    ],
  };
  for (const value of [repeated, { element: repeated, kind: "array" }]) {
    const result = decode(schemaWith(value));
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure.code, "invalid-input");
    assert.match(result.failure.message, /unique object property names/);
  }
  for (const value of [
    { kind: "array" },
    { element: { kind: "array" }, kind: "array" },
    { kind: "object", properties: [{ name: 1, value: string }] },
  ]) {
    assert.ok(Result.isFailure(decode(schemaWith(value))));
  }
});

test("keeps non-empty table and column comments and refuses empty ones", () => {
  const commented = (table: string, column: string) => {
    const input = schemaWith(string);
    const [relation] = input.relations;
    return {
      ...input,
      relations: [
        { ...relation!, columns: [{ ...relation!.columns[0]!, comment: column }], comment: table },
      ],
    };
  };
  const result = decode(commented("Table", "Column"));
  assert.ok(Result.isSuccess(result));
  assert.deepEqual(result.success, commented("Table", "Column"));
  for (const input of [commented("", "Column"), commented("Table", "")]) {
    const refused = decode(input);
    assert.ok(Result.isFailure(refused));
    assert.equal(refused.failure.code, "invalid-input");
  }
});

test("accepts contract versions 1 and 2 and normalizes them to version 2", () => {
  for (const version of [1, 2]) {
    const result = decode(schemaWith(string, version));
    assert.ok(Result.isSuccess(result));
    assert.deepEqual(result.success.contract, typeScriptApplicationContract);
  }
  assert.equal(typeScriptApplicationContract.version, 2);
  for (const version of [0, 3]) {
    const result = decode(schemaWith(string, version));
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure.code, "invalid-input");
  }
});

test("keeps column notes and refuses empty notes", () => {
  const withNotes = (notes: unknown) => {
    const input = schemaWith(string);
    const relation = input.relations[0]!;
    return {
      ...input,
      relations: [{ ...relation, columns: [{ ...relation.columns[0]!, notes }] }],
    };
  };
  const input = withNotes(["runtime profile bigint"]);
  const result = decode(input);
  assert.ok(Result.isSuccess(result));
  assert.deepEqual(result.success, input);
  for (const notes of [[], ["runtime profile bigint", ""]]) {
    const result = decode(withNotes(notes));
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure.code, "invalid-input");
  }
});
