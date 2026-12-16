import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  CodegenError,
  decodeGeneratorPlugin,
  decodeMapperPlugin,
  generate,
  mapProfiles,
} from "@uncutsql/core";
import type { CodegenDiagnostic, SemanticDatabaseSchema } from "@uncutsql/core";

const schema: SemanticDatabaseSchema = { dialect: "fixture", relations: [] };
const contract = { id: "fixture/application", version: 1 };
const diagnostic = {
  code: "fixture-diagnostic",
  message: "Review this mapping",
  severity: "error",
  subjects: [],
} as const satisfies CodegenDiagnostic;
const decoder = (value: unknown) => Effect.succeed(value);
const mapperPlugin = {
  decodeInput: decoder,
  decodeOptions: decoder,
  descriptor: { name: "Fixture mapper", output: contract },
};
const generatorPlugin = {
  decodeInput: decoder,
  decodeOptions: decoder,
  descriptor: {
    input: { id: contract.id, versions: [contract.version] },
    name: "Fixture generator",
  },
};

test("maps profiles once in input order and preserves diagnostics", (t) => {
  const map = t.mock.fn((input: unknown, options: unknown) => {
    assert.equal(input, schema);
    return Effect.succeed({ diagnostics: [diagnostic], schema: options });
  });
  const mapper = Effect.runSync(decodeMapperPlugin({ ...mapperPlugin, map }));
  const profiles = [
    { mapper, name: "second", options: "second schema" },
    { mapper, name: "first", options: "first schema" },
  ];

  assert.deepEqual(Effect.runSync(mapProfiles(schema, profiles)), [
    { mapper, name: "second", result: { diagnostics: [diagnostic], schema: "second schema" } },
    { mapper, name: "first", result: { diagnostics: [diagnostic], schema: "first schema" } },
  ]);
  assert.deepEqual(
    map.mock.calls.map(({ arguments: args }) => args[1]),
    ["second schema", "first schema"],
  );
});

test("returns a mapping failure with its profile name and continues mapping", () => {
  const error = new CodegenError({ code: "fixture-failed", message: "Cannot map this profile" });
  const mapper = Effect.runSync(
    decodeMapperPlugin({
      ...mapperPlugin,
      map: (_input: unknown, options: unknown) =>
        options === "broken"
          ? Effect.fail(error)
          : Effect.succeed({ diagnostics: [], schema: options }),
    }),
  );

  assert.deepEqual(
    Effect.runSync(
      mapProfiles(schema, [
        { mapper, name: "before", options: 1 },
        { mapper, name: "broken", options: "broken" },
        { mapper, name: "after", options: 2 },
      ]),
    ),
    [
      { mapper, name: "before", result: { diagnostics: [], schema: 1 } },
      { mapper, name: "broken", result: { error } },
      { mapper, name: "after", result: { diagnostics: [], schema: 2 } },
    ],
  );
});

const mappedProfile = () => ({
  mapper: Effect.runSync(
    decodeMapperPlugin({
      ...mapperPlugin,
      map: () => Effect.succeed({ diagnostics: [], schema: "mapped schema" }),
    }),
  ),
  name: "profile",
  result: { diagnostics: [], schema: "mapped schema" },
});

test("rejects an incompatible generator before running any generator", (t) => {
  const render = t.mock.fn(() => Effect.succeed({ artifacts: [], diagnostics: [] }));
  const compatible = Effect.runSync(
    decodeGeneratorPlugin({ ...generatorPlugin, generate: render }),
  );
  const incompatible = Effect.runSync(
    decodeGeneratorPlugin({
      ...generatorPlugin,
      descriptor: { ...generatorPlugin.descriptor, input: { id: contract.id, versions: [2] } },
      generate: render,
    }),
  );

  const result = Effect.runSync(
    Effect.result(
      generate(mappedProfile(), [
        { generator: compatible, name: "compatible", options: {} },
        { generator: incompatible, name: "incompatible", options: {} },
      ]),
    ),
  );
  assert.ok(Result.isFailure(result));
  assert.equal(result.failure.generator, "incompatible");
  assert.equal(result.failure.stage, "compatibility");
  assert.equal(result.failure.error.code, "incompatible-contract");
  assert.equal(render.mock.callCount(), 0);
});

test("runs compatible generators in order with the mapped schema and their options", (t) => {
  const render = t.mock.fn((value: unknown, options: unknown) =>
    Effect.succeed({
      artifacts: [{ content: String(value), path: `${options}.txt` }],
      diagnostics: [],
    }),
  );
  const generator = Effect.runSync(decodeGeneratorPlugin({ ...generatorPlugin, generate: render }));

  assert.deepEqual(
    Effect.runSync(
      generate(mappedProfile(), [
        { generator, name: "second", options: "second" },
        { generator, name: "first", options: "first" },
      ]),
    ),
    [
      {
        name: "second",
        result: { artifacts: [{ content: "mapped schema", path: "second.txt" }], diagnostics: [] },
      },
      {
        name: "first",
        result: { artifacts: [{ content: "mapped schema", path: "first.txt" }], diagnostics: [] },
      },
    ],
  );
  assert.deepEqual(
    render.mock.calls.map(({ arguments: args }) => args),
    [
      ["mapped schema", "second"],
      ["mapped schema", "first"],
    ],
  );
});
