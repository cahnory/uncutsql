import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  decodeTypeScriptApplicationSchema,
  makeTypeScriptFileGenerator,
  typeScriptApplicationContract,
} from "@uncutsql/typescript";
import type { TypeScriptValueType } from "@uncutsql/typescript";

const string = { kind: "primitive", name: "string" } as const;
const schemaWith = (select: unknown, version: number = typeScriptApplicationContract.version) => ({
  brand: { kind: "string", name: "~uncutsql/brand" },
  contract: { ...typeScriptApplicationContract, version },
  diagnostics: [],
  dialect: "sqlite",
  namedTypes: [],
  relations: [
    {
      columns: [
        {
          database: { declared: { status: "unknown" } },
          identity: { key: "c", table: { name: "t" } },
          insert: { allowed: false },
          propertyName: "c",
          select,
          update: { allowed: false },
        },
      ],
      foreignKeys: [],
      identity: { name: "t" },
      keys: [],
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

const assertRefused = (input: unknown, label = JSON.stringify(input)) => {
  const result = decode(input);
  assert.ok(Result.isFailure(result), label);
  assert.equal(result.failure.code, "invalid-input", label);
};

test("accepts contract version 5 only, here and in the file generator", () => {
  assert.equal(typeScriptApplicationContract.version, 5);
  assert.ok(Result.isSuccess(decode(schemaWith(string))));
  const plugin = makeTypeScriptFileGenerator({
    defaultFileName: "out.ts",
    displayName: "Test",
    name: "test",
    render: () => Result.succeed(""),
  });
  assert.deepEqual(plugin.descriptor.input.versions, [5]);
  for (const version of [1, 2, 3, 4, 6]) {
    const input = schemaWith(string, version);
    assertRefused(input);
    const refused = Effect.runSync(
      Effect.flip(plugin.decodeInput(input, { ...typeScriptApplicationContract, version })),
    );
    assert.equal(refused.code, "incompatible-contract");
  }
});

const number = { kind: "primitive", name: "number" } as const;
const bigint = { kind: "primitive", name: "bigint" } as const;
const boolean = { kind: "primitive", name: "boolean" } as const;
const brandOf = (base: unknown) => ({ base, identity: "id", kind: "brand" });
const reference = { id: "id", kind: "named" } as const;
const limited = (limits: unknown, value: unknown) => ({ kind: "limited", limits, value });
const withNamed = (select: unknown, value: unknown) => ({
  ...schemaWith(select),
  namedTypes: [{ id: "id", name: "Id", value }],
});

test("decodes limits on primitives, brands and named brands, and non-finite numbers", () => {
  const nonFinite = { ...number, nonFinite: ["NaN", "-Infinity"] };
  const inputs = [
    schemaWith(nonFinite),
    schemaWith(
      limited(
        { integer: true, maximum: "9007199254740991", minimum: "-9007199254740991" },
        nonFinite,
      ),
    ),
    schemaWith(limited({ maximum: "9223372036854775807", minimum: "0" }, bigint)),
    schemaWith(limited({ maxLength: 1 }, brandOf(string))),
    schemaWith(limited({ decimal: { digits: 2, scale: 4 } }, string)),
    withNamed(limited({ integer: true }, reference), brandOf(number)),
  ];
  for (const input of inputs) {
    const result = decode(input);
    assert.ok(Result.isSuccess(result));
    assert.deepEqual(result.success, input);
  }
});

test("refuses an empty, repeated, unordered or unknown nonFinite", () => {
  for (const nonFinite of [[], ["NaN", "NaN"], ["Infinity", "NaN"], ["-0"]]) {
    assertRefused(schemaWith({ ...number, nonFinite }));
  }
});

test("refuses empty limits and a limited atom inside a limited atom", () => {
  assertRefused(schemaWith(limited({}, number)));
  assertRefused(schemaWith(limited({ unknown: 1 }, number)));
  assertRefused(schemaWith(limited({ integer: true }, limited({ integer: true }, number))));
});

test("refuses a limited value that is not a primitive, brand or named reference", () => {
  for (const value of [
    { kind: "null" },
    { kind: "literal", value: 1 },
    { kind: "union", members: [number, string] },
  ]) {
    assertRefused(schemaWith(limited({ integer: true }, value)));
  }
});

const mismatches: readonly [Record<string, unknown>, readonly unknown[]][] = [
  [{ integer: true }, [bigint, string, boolean]],
  [{ minimum: "0" }, [string, boolean]],
  [{ maximum: "0" }, [string, boolean]],
  [{ maxLength: 1 }, [number, bigint, boolean]],
  [{ decimal: { digits: 1, scale: 0 } }, [bigint, boolean]],
];

test("refuses limits that don't match the primitive, brand or named brand base", () => {
  for (const [limits, bases] of mismatches) {
    for (const base of bases) {
      assertRefused(schemaWith(limited(limits, base)));
      assertRefused(schemaWith(limited(limits, brandOf(base))));
      assertRefused(withNamed(limited(limits, reference), brandOf(base)));
    }
  }
});

test("refuses a limited brand or named type without a primitive brand base", () => {
  const limits = { integer: true };
  for (const base of [{ kind: "union", members: [number, bigint] }, reference, brandOf(number)]) {
    assertRefused(schemaWith(limited(limits, brandOf(base))));
    assertRefused(withNamed(limited(limits, reference), brandOf(base)));
  }
  assertRefused(withNamed(limited(limits, reference), number));
  // Named references are checked at any depth, in columns and in named types.
  const nested = { element: limited(limits, reference), kind: "array" };
  assertRefused(withNamed(nested, brandOf(string)));
  assertRefused({
    ...schemaWith(string),
    namedTypes: [
      { id: "id", name: "Id", value: brandOf(string) },
      { id: "list", name: "List", value: nested },
    ],
  });
  // An unknown id is left to the generators' missing-type errors.
  assert.ok(Result.isSuccess(decode(schemaWith(limited(limits, reference)))));
});

test("refuses invalid bounds, maxLength and decimal", () => {
  for (const bound of ["1.5", "1e3", "01", "+1", "-", "", 1]) {
    assertRefused(schemaWith(limited({ minimum: bound }, bigint)));
    assertRefused(schemaWith(limited({ maximum: bound }, bigint)));
  }
  for (const bound of ["9007199254740992", "-9007199254740993"]) {
    assertRefused(schemaWith(limited({ minimum: bound }, number)));
    assertRefused(schemaWith(limited({ maximum: bound }, number)));
  }
  for (const maxLength of [0, -1, 1.5, 2 ** 53, "1"]) {
    assertRefused(schemaWith(limited({ maxLength }, string)), String(maxLength));
  }
  for (const [digits, scale] of [
    [0, 0],
    [1.5, 0],
    [2 ** 53, 0],
    [1, -1],
    [1, 0.5],
    [1, 2 ** 53],
  ]) {
    assertRefused(
      schemaWith(limited({ decimal: { digits, scale } }, string)),
      `${digits},${scale}`,
    );
  }
  assertRefused(schemaWith(limited({ integer: false }, number)));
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
