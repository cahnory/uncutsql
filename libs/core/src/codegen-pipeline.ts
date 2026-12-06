import { Data, Effect } from "effect";

import { validateApplicationCompatibility } from "./codegen-validation.ts";
import type { DynamicGeneratorPlugin, DynamicMapperPlugin } from "./codegen-validation.ts";
import type { CodegenError, GenerationResult, MappingResult } from "./codegen.ts";
import type { SemanticDatabaseSchema } from "./semantic.ts";

export interface MappingFailure {
  readonly error: CodegenError;
}

export interface MappedProfile {
  readonly mapper: DynamicMapperPlugin;
  readonly name: string;
  readonly result: MappingResult<unknown> | MappingFailure;
}

/** Map every profile in order, retaining errors and diagnostics for the caller. */
export const mapProfiles = (
  schema: SemanticDatabaseSchema,
  profiles: readonly {
    readonly mapper: DynamicMapperPlugin;
    readonly name: string;
    readonly options: unknown;
  }[],
): Effect.Effect<readonly MappedProfile[]> =>
  Effect.forEach(profiles, ({ mapper, name, options }) =>
    mapper.map(schema, options).pipe(
      Effect.match({
        onFailure: (error) => ({ mapper, name, result: { error } }),
        onSuccess: (result) => ({ mapper, name, result }),
      }),
    ),
  );

export class GenerationFailure extends Data.TaggedError("GenerationFailure")<{
  readonly error: CodegenError;
  readonly generator: string;
  readonly stage: "compatibility" | "generation";
}> {}

/** Check the entire batch's contracts before invoking any generator. */
export const generate = (
  mapped: MappedProfile & { readonly result: MappingResult<unknown> },
  generators: readonly {
    readonly generator: DynamicGeneratorPlugin;
    readonly name: string;
    readonly options: unknown;
  }[],
): Effect.Effect<
  readonly { readonly name: string; readonly result: GenerationResult }[],
  GenerationFailure
> =>
  Effect.gen(function* () {
    const output = mapped.mapper.descriptor.output;
    yield* Effect.forEach(
      generators,
      ({ generator, name }) =>
        validateApplicationCompatibility(output, generator.descriptor.input).pipe(
          Effect.mapError(
            (error) => new GenerationFailure({ error, generator: name, stage: "compatibility" }),
          ),
        ),
      { discard: true },
    );
    return yield* Effect.forEach(generators, ({ generator, name, options }) =>
      generator.generate(output, mapped.result.schema, options).pipe(
        Effect.mapError(
          (error) => new GenerationFailure({ error, generator: name, stage: "generation" }),
        ),
        Effect.map((result) => ({ name, result })),
      ),
    );
  });
