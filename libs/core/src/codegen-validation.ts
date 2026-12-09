import { Effect, Option, Result, Schema } from "effect";

import { CodegenError } from "./codegen.ts";
import type {
  ApplicationContract,
  GenerationResult,
  GeneratorDescriptor,
  MapperDescriptor,
  MapperSubjectDescription,
  MappingResult,
} from "./codegen.ts";
import type { SemanticSubject } from "./semantic.ts";

const identifier = Schema.Trimmed.check(Schema.isNonEmpty());
const version = Schema.Int.check(Schema.isGreaterThan(0));
const applicationContract = Schema.Struct({ id: identifier, version });
const generatorInput = Schema.Struct({ id: identifier, versions: Schema.NonEmptyArray(version) });
const mapperDescriptor = Schema.Struct({ name: identifier, output: applicationContract });
const generatorDescriptor = Schema.Struct({ input: generatorInput, name: identifier });

export const relationIdentitySchema = Schema.Struct({
  catalog: Schema.optionalKey(Schema.String),
  name: Schema.String,
  schema: Schema.optionalKey(Schema.String),
});
export const codegenDiagnosticSchema = Schema.Struct({
  code: identifier,
  message: Schema.NonEmptyString,
  severity: Schema.Literals(["error", "warning"]),
  subjects: Schema.Array(
    Schema.Union([
      Schema.Struct({
        identity: Schema.Struct({ key: Schema.String, table: relationIdentitySchema }),
        kind: Schema.Literal("column"),
      }),
      Schema.Struct({ identity: relationIdentitySchema, kind: Schema.Literal("relation") }),
    ]),
  ),
});
const diagnostics = Schema.Array(codegenDiagnosticSchema);
const taggedCodegenError = Schema.Struct({
  _tag: Schema.Literal("CodegenError"),
  code: identifier,
  diagnostics: Schema.optionalKey(diagnostics),
  message: Schema.String,
  path: Schema.optionalKey(Schema.String),
});
export const artifactPathSchema = Schema.String.check(
  Schema.makeFilter(
    (path: string) =>
      !path.includes("\\") &&
      !path.includes(":") &&
      !path.includes("\0") &&
      path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."),
    { expected: "a slash-separated relative file path without traversal" },
  ),
);
const artifact = Schema.Struct({ content: Schema.String, path: artifactPathSchema });
const generationResult = Schema.Struct({
  artifacts: Schema.Array(artifact),
  diagnostics,
});
const mappingResult = Schema.Struct({
  diagnostics,
  schema: Schema.Unknown,
});
const stringList = Schema.Array(Schema.String);
const mapperSubjectDescriptionSchema = Schema.Struct({
  definitions: Schema.optionalKey(stringList),
  language: Schema.NonEmptyString,
  notes: Schema.optionalKey(stringList),
  types: Schema.Array(Schema.Struct({ label: Schema.NonEmptyString, text: Schema.String })),
});
const subjectDescription = Schema.UndefinedOr(mapperSubjectDescriptionSchema);

const wrapError = (cause: unknown, code: string, path: string, fallback: string) => {
  if (cause instanceof CodegenError) {
    return cause;
  }
  // An independently loaded core entry point can have a different CodegenError constructor.
  const details = Schema.decodeUnknownOption(taggedCodegenError)(cause);
  if (Option.isSome(details)) {
    const { _tag, ...fields } = details.value;
    return new CodegenError({ ...fields, cause });
  }
  return new CodegenError({
    cause,
    code,
    message: cause instanceof Error ? cause.message : fallback,
    path,
  });
};

/** Decode in a guard: third-party values can throw from getters or proxy traps. */
const validate = <A>(
  decode: () => Result.Result<A, unknown>,
  code: string,
  path: string,
): Result.Result<A, CodegenError> =>
  Result.mapError(
    Result.flatMap(Result.try({ catch: (cause) => cause, try: decode }), (result) => result),
    (cause) => wrapError(cause, code, path, "Invalid codegen value"),
  );

/** Check the exact application contract ID and an explicitly accepted version. */
export const validateApplicationCompatibility = (
  output: ApplicationContract,
  input: GeneratorDescriptor["input"],
): Effect.Effect<ApplicationContract, CodegenError> =>
  Effect.gen(function* () {
    const contract = yield* Effect.fromResult(
      validate(
        () => Schema.decodeUnknownResult(applicationContract)(output),
        "invalid-contract",
        "output",
      ),
    );
    const accepted = yield* Effect.fromResult(
      validate(
        () => Schema.decodeUnknownResult(generatorInput)(input),
        "invalid-contract",
        "input",
      ),
    );
    if (contract.id !== accepted.id || !accepted.versions.includes(contract.version)) {
      return yield* new CodegenError({
        code: "incompatible-contract",
        message: `Received application contract ${contract.id}@${contract.version}. Expected ${accepted.id} at one of versions ${accepted.versions.join(", ")}.`,
        path: "input",
      });
    }
    return contract;
  });

/** Validate the text artifact and diagnostic envelopes before handing results to a consumer. */
export const decodeGenerationResult = (
  value: unknown,
): Effect.Effect<GenerationResult, CodegenError> =>
  Effect.fromResult(
    validate(
      () => Schema.decodeUnknownResult(generationResult)(value),
      "invalid-result",
      "generation",
    ),
  );

export interface DynamicMapperPlugin {
  /** Synchronous and optional. Fails with a CodegenError when the plugin fails or returns an invalid value. */
  readonly describe?: (
    schema: unknown,
    subject: SemanticSubject,
  ) => Result.Result<MapperSubjectDescription | undefined, CodegenError>;
  readonly descriptor: MapperDescriptor;
  readonly map: (
    schema: unknown,
    options: unknown,
  ) => Effect.Effect<MappingResult<unknown>, CodegenError>;
}

export interface DynamicGeneratorPlugin {
  readonly descriptor: GeneratorDescriptor;
  readonly generate: (
    contract: ApplicationContract,
    schema: unknown,
    options: unknown,
  ) => Effect.Effect<GenerationResult, CodegenError>;
}

const readExport = (value: unknown, kind: "mapper" | "generator") =>
  value === null || typeof value !== "object" || Array.isArray(value)
    ? Result.fail(new Error(`Expected a ${kind} plugin object`))
    : Result.succeed(value as Record<string, unknown>);

const method = (plugin: Record<string, unknown>, name: string) => {
  const callback = plugin[name];
  return typeof callback === "function"
    ? Result.succeed((...args: readonly unknown[]): unknown =>
        Reflect.apply(callback, plugin, args),
      )
    : Result.fail(
        new CodegenError({
          code: "invalid-plugin",
          message: `Plugin requires a ${name}() method`,
          path: name,
        }),
      );
};

const invoke = (callback: () => unknown, code: string, path: string) =>
  Effect.flatMap(
    Effect.fromResult(
      validate(
        () => {
          const result = callback();
          // Dynamic exports supply their own Effect services, like dialect exports.
          return Effect.isEffect(result)
            ? Result.succeed(result as Effect.Effect<unknown, unknown>)
            : Result.fail(
                new CodegenError({
                  code: "invalid-plugin",
                  message: `${path}() must return an Effect`,
                  path,
                }),
              );
        },
        "invalid-plugin",
        path,
      ),
    ),
    (effect) =>
      Effect.mapError(effect, (cause) => wrapError(cause, code, path, `Plugin ${path}() failed`)),
  );

/** Optional capability: absent gives no describer; a present value must be a function. */
const optionalDescribe = (
  plugin: Record<string, unknown>,
): Result.Result<DynamicMapperPlugin["describe"], CodegenError> => {
  if (!("describe" in plugin)) {
    return Result.succeed(undefined);
  }
  const callback = plugin.describe;
  if (typeof callback !== "function") {
    return Result.fail(
      new CodegenError({
        code: "invalid-plugin",
        message: "Plugin describe() must be a function",
        path: "describe",
      }),
    );
  }
  const failed = (cause: unknown) =>
    new CodegenError({
      cause,
      code: "description-failed",
      message: cause instanceof Error ? cause.message : "Plugin describe() failed",
      path: "describe",
    });
  const invalid = (cause: unknown) =>
    new CodegenError({
      cause,
      code: "invalid-description",
      message: "Plugin describe() returned an invalid subject description",
      path: "describe",
    });
  return Result.succeed((schema, subject) =>
    Result.flatMap(
      Result.try({ catch: failed, try: () => Reflect.apply(callback, plugin, [schema, subject]) }),
      (result: unknown) => {
        if (!Result.isResult(result)) {
          return Result.fail(invalid(result));
        }
        return Result.isFailure(result)
          ? Result.fail(failed(result.failure))
          : Result.mapError(
              Schema.decodeUnknownResult(subjectDescription)(result.success),
              invalid,
            );
      },
    ),
  );
};

/** Validate the mapper value selected from a module by the consumer. */
export const decodeMapperPlugin = (
  value: unknown,
): Effect.Effect<DynamicMapperPlugin, CodegenError> =>
  Effect.fromResult(
    validate(
      () =>
        Result.gen(function* () {
          const plugin = yield* readExport(value, "mapper");
          const descriptor = yield* Schema.decodeUnknownResult(mapperDescriptor)(plugin.descriptor);
          const decodeInput = yield* method(plugin, "decodeInput");
          const decodeOptions = yield* method(plugin, "decodeOptions");
          const map = yield* method(plugin, "map");
          const describeSubject = yield* optionalDescribe(plugin);
          const mapper: DynamicMapperPlugin = {
            descriptor,
            ...(describeSubject === undefined ? {} : { describe: describeSubject }),
            map: (schema, options) =>
              Effect.gen(function* () {
                const input = yield* invoke(
                  () => decodeInput(schema),
                  "invalid-input",
                  "decodeInput",
                );
                const settings = yield* invoke(
                  () => decodeOptions(options),
                  "invalid-options",
                  "decodeOptions",
                );
                const result = yield* invoke(() => map(input, settings), "mapping-failed", "map");
                return yield* Effect.fromResult(
                  validate(
                    () => Schema.decodeUnknownResult(mappingResult)(result),
                    "invalid-result",
                    "mapping",
                  ),
                );
              }),
          };
          return mapper;
        }),
      "invalid-plugin",
      "mapper",
    ),
  );

/** Validate the generator value selected from a module by the consumer. */
export const decodeGeneratorPlugin = (
  value: unknown,
): Effect.Effect<DynamicGeneratorPlugin, CodegenError> =>
  Effect.fromResult(
    validate(
      () =>
        Result.gen(function* () {
          const plugin = yield* readExport(value, "generator");
          const descriptor = yield* Schema.decodeUnknownResult(generatorDescriptor)(
            plugin.descriptor,
          );
          const decodeInput = yield* method(plugin, "decodeInput");
          const decodeOptions = yield* method(plugin, "decodeOptions");
          const generate = yield* method(plugin, "generate");
          const generator: DynamicGeneratorPlugin = {
            descriptor,
            generate: (contract, schema, options) =>
              Effect.gen(function* () {
                const compatible = yield* validateApplicationCompatibility(
                  contract,
                  descriptor.input,
                );
                const input = yield* invoke(
                  () => decodeInput(schema, compatible),
                  "invalid-input",
                  "decodeInput",
                );
                const settings = yield* invoke(
                  () => decodeOptions(options),
                  "invalid-options",
                  "decodeOptions",
                );
                const result = yield* invoke(
                  () => generate(input, settings),
                  "generation-failed",
                  "generate",
                );
                return yield* decodeGenerationResult(result);
              }),
          };
          return generator;
        }),
      "invalid-plugin",
      "generator",
    ),
  );
