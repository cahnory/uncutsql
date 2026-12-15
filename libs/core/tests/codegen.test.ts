import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result, Schema } from "effect";

import {
  CodegenError,
  decodeGenerationResult,
  decodeGeneratorPlugin,
  decodeMapperPlugin,
} from "@uncutsql/core";
import type {
  CodegenDiagnostic,
  GeneratorPlugin,
  MapperPlugin,
  SemanticDatabaseSchema,
} from "@uncutsql/core";

const contract = { id: "synthetic/application", version: 2 };
const identity = { catalog: "tenant", name: "items", schema: "public" };
const diagnostic = {
  code: "synthetic-note",
  message: "Review the mapped item name",
  severity: "warning",
  subjects: [{ identity, kind: "relation" }],
} as const satisfies CodegenDiagnostic;

const mappedSchema = Schema.Struct({ label: Schema.String });
const semanticInput = Schema.Struct({
  relations: Schema.Array(Schema.Struct({ name: Schema.String })),
});
const mapper = {
  decodeInput: Schema.decodeUnknownEffect(semanticInput),
  decodeOptions: Schema.decodeUnknownEffect(Schema.Struct({ prefix: Schema.String })),
  descriptor: { name: "synthetic mapper", output: contract },
  map: (schema, options) =>
    Effect.succeed({
      diagnostics: [diagnostic],
      schema: {
        label: options.prefix + schema.relations.map((relation) => relation.name).join(","),
      },
    }),
} satisfies MapperPlugin<
  typeof semanticInput.Type,
  typeof mappedSchema.Type,
  { readonly prefix: string },
  Schema.SchemaError
>;

const generator = {
  decodeInput: (value, accepted) => {
    assert.equal(accepted.version, 2);
    return Schema.decodeUnknownEffect(mappedSchema)(value);
  },
  decodeOptions: Schema.decodeUnknownEffect(Schema.Struct({ file: Schema.String })),
  descriptor: { input: { id: contract.id, versions: [1, 2] }, name: "synthetic generator" },
  generate: (schema, options) =>
    Effect.succeed({
      artifacts: [{ content: schema.label, path: options.file }],
      diagnostics: [diagnostic],
    }),
} satisfies GeneratorPlugin<
  typeof mappedSchema.Type,
  { readonly file: string },
  Schema.SchemaError
>;

const failure = (effect: Effect.Effect<unknown, CodegenError>, code: string, path: string) => {
  const result = Effect.runSync(Effect.result(effect));
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof CodegenError);
  assert.equal(result.failure.code, code);
  assert.equal(result.failure.path, path);
  return result.failure;
};

test("codegen composes dynamic plugins with their own input and option decoders", () => {
  const schema: SemanticDatabaseSchema = {
    dialect: "fixture",
    relations: [
      {
        columns: [],
        foreignKeys: [],
        identity,
        keys: [],
        kind: "table",
        name: "Items",
        status: "resolved",
      },
    ],
  };
  const result = Effect.runSync(
    Effect.gen(function* () {
      const m = yield* decodeMapperPlugin(mapper);
      const g = yield* decodeGeneratorPlugin(generator);
      const mapped = yield* m.map(schema, { prefix: "mapped " });
      const generated = yield* g.generate(m.descriptor.output, mapped.schema, {
        file: "types/items.txt",
      });
      return { generated, mapped };
    }),
  );
  assert.deepEqual(result.mapped, { diagnostics: [diagnostic], schema: { label: "mapped Items" } });
  assert.deepEqual(result.generated, {
    artifacts: [{ content: "mapped Items", path: "types/items.txt" }],
    diagnostics: [diagnostic],
  });
});

test("a generator renders a standalone mapped schema with decoded options", () => {
  const g = Effect.runSync(
    decodeGeneratorPlugin({
      ...generator,
      decodeOptions: (value: unknown) => Effect.succeed({ file: String(value) + ".txt" }),
      generate: (...args: Parameters<typeof generator.generate>) => {
        assert.deepEqual(args, [{ label: "standalone" }, { file: "index.txt" }]);
        return generator.generate(...args);
      },
    }),
  );
  assert.deepEqual(
    Effect.runSync(g.generate(contract, { label: "standalone" }, "index")).artifacts,
    [{ content: "standalone", path: "index.txt" }],
  );
  assert.equal(
    Effect.runSync(generator.generate({ label: "typed" }, { file: "typed.txt" })).artifacts[0]
      ?.content,
    "typed",
  );
});

test("codegen rejects incompatible exact IDs and versions before plugin invocation", () => {
  const g = Effect.runSync(
    decodeGeneratorPlugin({
      ...generator,
      decodeInput: () => assert.fail("input decoder must not run"),
      decodeOptions: () => assert.fail("option decoder must not run"),
      generate: () => assert.fail("renderer must not run"),
    }),
  );
  for (const output of [
    { ...contract, version: 3 },
    { ...contract, id: contract.id.toUpperCase() },
  ]) {
    const error = failure(g.generate(output, {}, {}), "incompatible-contract", "input");
    assert.ok(error.message.includes(output.id + "@" + output.version));
  }
  failure(g.generate({ ...contract, version: 0 }, {}, {}), "invalid-contract", "output");
});

test("codegen rejects malformed exports and method return values", () => {
  failure(decodeMapperPlugin(null), "invalid-plugin", "mapper");
  failure(
    decodeMapperPlugin({
      ...mapper,
      descriptor: { ...mapper.descriptor, output: { ...contract, id: " " } },
    }),
    "invalid-plugin",
    "mapper",
  );
  for (const versions of [[], [1.5], ["2"], [Number.MAX_SAFE_INTEGER + 1]]) {
    failure(
      decodeGeneratorPlugin({
        ...generator,
        descriptor: { ...generator.descriptor, input: { id: contract.id, versions } },
      }),
      "invalid-plugin",
      "generator",
    );
  }
  failure(decodeGeneratorPlugin({ ...generator, generate: 0 }), "invalid-plugin", "generate");
  failure(
    decodeMapperPlugin({ ...mapper, decodeOptions: undefined }),
    "invalid-plugin",
    "decodeOptions",
  );

  const m = Effect.runSync(
    decodeMapperPlugin({ ...mapper, decodeInput: (value: unknown) => value }),
  );
  failure(m.map({ relations: [] }, {}), "invalid-plugin", "decodeInput");
  const g = Effect.runSync(
    decodeGeneratorPlugin({ ...generator, generate: () => ({ artifacts: [], diagnostics: [] }) }),
  );
  failure(
    g.generate(contract, { label: "mapped" }, { file: "index.txt" }),
    "invalid-plugin",
    "generate",
  );
});

test("codegen surfaces invalid inputs, options and structured plugin failures", () => {
  const m = Effect.runSync(
    decodeMapperPlugin({ ...mapper, map: () => assert.fail("mapper must not run") }),
  );
  failure(m.map({}, {}), "invalid-input", "decodeInput");
  failure(m.map({ relations: [] }, {}), "invalid-options", "decodeOptions");
  const g = Effect.runSync(
    decodeGeneratorPlugin({ ...generator, generate: () => assert.fail("renderer must not run") }),
  );
  failure(g.generate(contract, { label: false }, {}), "invalid-input", "decodeInput");
  failure(g.generate(contract, { label: "mapped" }, {}), "invalid-options", "decodeOptions");

  const unsupported = new CodegenError({
    code: "synthetic-unsupported-representation",
    diagnostics: [{ ...diagnostic, severity: "error" }],
    message: "The target cannot render the supplied representation",
    path: "label",
  });
  const reject = Effect.runSync(
    decodeGeneratorPlugin({ ...generator, generate: () => Effect.fail(unsupported) }),
  );
  assert.equal(
    failure(
      reject.generate(contract, { label: "mapped" }, { file: "index.txt" }),
      unsupported.code,
      "label",
    ),
    unsupported,
  );
});

test("codegen validates mapping, artifact and diagnostic envelopes", () => {
  const m = Effect.runSync(
    decodeMapperPlugin({ ...mapper, map: () => Effect.succeed({ diagnostics: [] }) }),
  );
  failure(m.map({ relations: [] }, { prefix: "" }), "invalid-result", "mapping");

  const valid = { artifacts: [{ content: "", path: "nested/out.txt" }], diagnostics: [] };
  assert.deepEqual(Effect.runSync(decodeGenerationResult(valid)), valid);
  for (const path of [
    "",
    "/",
    ".",
    "../out.txt",
    "a/../out.txt",
    "a//out.txt",
    "a/",
    "C:/out.txt",
    "C:out.txt",
    "a\\out.txt",
    "a\0.txt",
  ]) {
    const error = failure(
      decodeGenerationResult({ ...valid, artifacts: [{ content: "text", path }] }),
      "invalid-result",
      "generation",
    );
    assert.match(error.message, /artifacts.*0.*path/s);
  }
  const g = Effect.runSync(
    decodeGeneratorPlugin({
      ...generator,
      generate: () => Effect.succeed({ ...valid, artifacts: [{ content: 42, path: "out.txt" }] }),
    }),
  );
  failure(
    g.generate(contract, { label: "mapped" }, { file: "out.txt" }),
    "invalid-result",
    "generation",
  );
  failure(
    decodeGenerationResult({
      ...valid,
      diagnostics: [{ ...diagnostic, subjects: [{ kind: "relation" }] }],
    }),
    "invalid-result",
    "generation",
  );
});

test("codegen preserves structured failures from an independent plugin entry point", () => {
  const foreignError = Object.assign(new Error("Cannot represent this column"), {
    _tag: "CodegenError",
    code: "synthetic-unsupported-column",
    diagnostics: [diagnostic],
    path: "label",
  });
  const g = Effect.runSync(
    decodeGeneratorPlugin({ ...generator, generate: () => Effect.fail(foreignError) }),
  );
  const error = failure(
    g.generate(contract, { label: "mapped" }, { file: "out.txt" }),
    foreignError.code,
    "label",
  );
  assert.equal(error.message, foreignError.message);
  assert.deepEqual(error.diagnostics, [diagnostic]);
  assert.equal(error.cause, foreignError);
});

const description = {
  definitions: ["type Id = number & { readonly __brand: 'Id' }"],
  language: "typescript",
  notes: ["override items.id"],
  types: [
    { label: "select", text: "Id" },
    { label: "insert", text: "Id | undefined" },
  ],
} as const;
const subject = { column: { key: "id", table: identity } } as const;

test("codegen exposes an optional mapper description only when the plugin declares one", () => {
  assert.equal(Effect.runSync(decodeMapperPlugin(mapper)).describe, undefined);
  failure(
    decodeMapperPlugin({ ...mapper, describe: "not a function" as never }),
    "invalid-plugin",
    "describe",
  );
  failure(
    decodeMapperPlugin({ ...mapper, describe: undefined as never }),
    "invalid-plugin",
    "describe",
  );
});

test("codegen passes valid and undefined mapper descriptions through", () => {
  const schema = { label: "mapped" };
  const m = Effect.runSync(
    decodeMapperPlugin({ ...mapper, describe: () => Result.succeed(description) }),
  );
  assert.ok(m.describe);
  assert.deepEqual(m.describe(schema, subject), Result.succeed(description));

  const empty = Effect.runSync(
    decodeMapperPlugin({ ...mapper, describe: () => Result.succeed(undefined) }),
  );
  assert.deepEqual(empty.describe?.(schema, subject), Result.succeed(undefined));
});

test("codegen calls describe on the plugin with the mapped schema and subject unchanged", () => {
  const received: unknown[] = [];
  const plugin = {
    ...mapper,
    describe(this: unknown, value: unknown, target: unknown) {
      received.push(this, value, target);
      return Result.succeed(undefined);
    },
  };
  const m = Effect.runSync(decodeMapperPlugin(plugin));
  const schema = { label: "mapped" };
  m.describe?.(schema, subject);
  assert.deepEqual(received, [plugin, schema, subject]);
});

test("codegen refuses invalid mapper descriptions with invalid-description", () => {
  const invalid = [
    { ...description, language: "" },
    { ...description, types: [{ label: "", text: "Id" }] },
    { ...description, types: [{ label: "select" }] },
    { ...description, notes: [1] },
    "not an object",
  ].map((value) => Result.succeed(value));
  // A plain description instead of a Result is refused too.
  for (const value of [...invalid, description]) {
    const m = Effect.runSync(decodeMapperPlugin({ ...mapper, describe: () => value as never }));
    const described = m.describe?.({}, subject);
    assert.ok(described && Result.isFailure(described));
    const thrown = described.failure;
    assert.ok(thrown instanceof CodegenError);
    assert.equal(thrown.code, "invalid-description");
    assert.equal(thrown.path, "describe");
  }
});

test("codegen reports a throwing mapper description as description-failed", () => {
  const cause = new Error("the renderer broke");
  const m = Effect.runSync(
    decodeMapperPlugin({
      ...mapper,
      describe: () => {
        throw cause;
      },
    }),
  );
  const described = m.describe?.({}, subject);
  assert.ok(described && Result.isFailure(described));
  const thrown = described.failure;
  assert.ok(thrown instanceof CodegenError);
  assert.equal(thrown.code, "description-failed");
  assert.equal(thrown.path, "describe");
  assert.equal(thrown.cause, cause);
});

test("codegen reports a failed mapper description as description-failed", () => {
  const cause = new Error("the renderer failed");
  const m = Effect.runSync(decodeMapperPlugin({ ...mapper, describe: () => Result.fail(cause) }));
  const described = m.describe?.({}, subject);
  assert.ok(described && Result.isFailure(described));
  assert.equal(described.failure.code, "description-failed");
  assert.equal(described.failure.message, cause.message);
  assert.equal(described.failure.cause, cause);
});
