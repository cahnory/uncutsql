import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { decodeDatabaseSchema, SchemaModelError } from "../src/index.ts";

const valid = () => ({
  tables: [
    {
      columns: [
        { constraints: [], dataType: { args: [10, 2], name: "decimal" }, key: "id", name: "id" },
      ],
      constraints: [{ kind: "PrimaryKey", properties: { columns: ["id"] } }],
      identity: { catalog: "app", name: "t", schema: "public" },
      name: "t",
      options: { "vendor:feature": true },
    },
  ],
});

test("external shared models decode without discarding semantic values", () => {
  const model = valid();
  assert.equal(Effect.runSync(decodeDatabaseSchema(model)), model);
  assert.deepEqual(Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(model)))), model);
});

test("malformed model shapes and unknown fields produce path-based typed errors", () => {
  for (const [value, path] of [
    [null, "$database"],
    [{ tables: "bad" }, "$database.tables"],
    [{ future: true, tables: [] }, "$database.future"],
    [
      { tables: [{ ...valid().tables[0]!, columns: [{ dataType: null, key: "id", name: "id" }] }] },
      "$database.tables[0].columns[0].constraints",
    ],
    [
      { tables: [{ ...valid().tables[0]!, identity: { catalog: 1, name: "t" } }] },
      "$database.tables[0].identity.catalog",
    ],
  ] as const) {
    const result = Effect.runSync(Effect.result(decodeDatabaseSchema(value)));
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof SchemaModelError);
    assert.equal(result.failure.path, path);
  }
});

test("non-JSON values and cycles cannot enter a serialized baseline", () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  for (const dataType of [NaN, Infinity, undefined, new Date(), cycle]) {
    const model = {
      tables: [
        { ...valid().tables[0]!, columns: [{ ...valid().tables[0]!.columns[0]!, dataType }] },
      ],
    };
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(decodeDatabaseSchema(model)))));
  }
});

// ADR 0020 Decision 2: an index carries an optional namespaced options map.
const withIndexOptions = (options: unknown) => ({
  tables: [
    {
      ...valid().tables[0]!,
      indexes: [
        { key: "i", name: "i", options, terms: [{ column: "id" }], unique: false, where: null },
      ],
    },
  ],
});

test("index options decode as a namespaced map of semantic values", () => {
  for (const options of [{}, { "vendor:include": ["id"], "vendor:method": "m" }]) {
    const model = withIndexOptions(options);
    assert.deepEqual(
      Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(model)))),
      model,
    );
  }
});

test("malformed index options fail at their path", () => {
  for (const [options, path] of [
    [null, "$database.tables[0].indexes[0].options"],
    ["m", "$database.tables[0].indexes[0].options"],
    [["m"], "$database.tables[0].indexes[0].options"],
  ] as const) {
    const result = Effect.runSync(Effect.result(decodeDatabaseSchema(withIndexOptions(options))));
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof SchemaModelError);
    assert.equal(result.failure.path, path);
  }
  for (const value of [NaN, undefined, new Date()]) {
    const model = withIndexOptions({ "vendor:method": value });
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(decodeDatabaseSchema(model)))));
  }
});

// ADR 0020 Decision 6: a view carries an optional namespaced options map.
const withViewOptions = (options: unknown) => ({
  tables: [],
  views: [{ identity: { name: "v", schema: "s" }, name: "v", options, query: { select: 1 } }],
});

test("view options decode as a namespaced map of semantic values", () => {
  for (const options of [{}, { "vendor:materialized": true }]) {
    const model = withViewOptions(options);
    assert.deepEqual(
      Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(model)))),
      model,
    );
  }
});

test("trigger scope decodes only as target and stays optional", () => {
  const trigger = { definition: null, identity: { name: "t" }, name: "t", target: { name: "u" } };
  for (const item of [trigger, { ...trigger, scope: "target" }]) {
    const model = { tables: [], triggers: [item] };
    assert.equal(Effect.runSync(decodeDatabaseSchema(model)), model);
  }
  for (const scope of ["namespace", null]) {
    const model = { tables: [], triggers: [{ ...trigger, scope }] };
    const result = Effect.runSync(Effect.result(decodeDatabaseSchema(model)));
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof SchemaModelError);
    assert.equal(result.failure.path, "$database.triggers[0].scope");
  }
});

test("malformed view options fail at their path", () => {
  for (const options of [null, "m", ["m"]]) {
    const result = Effect.runSync(Effect.result(decodeDatabaseSchema(withViewOptions(options))));
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof SchemaModelError);
    assert.equal(result.failure.path, "$database.views[0].options");
  }
});
