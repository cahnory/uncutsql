import { Data } from "effect";
import type { Effect } from "effect";

import type { SemanticDiagnostic } from "./semantic.ts";

/** Stable application contract identity, independent of the plugin package version. */
export interface ApplicationContract {
  readonly id: string;
  /** Positive safe integer. */
  readonly version: number;
}

export interface MapperDescriptor {
  readonly name: string;
  readonly output: ApplicationContract;
}

export interface GeneratorDescriptor {
  readonly input: {
    readonly id: string;
    /** Explicitly supported versions of this application contract. */
    readonly versions: readonly number[];
  };
  readonly name: string;
}

/** A diagnostic can name database relations or columns, or have no subjects. */
export type CodegenDiagnostic = SemanticDiagnostic;

export class CodegenError extends Data.TaggedError("CodegenError")<{
  readonly cause?: unknown;
  readonly code: string;
  readonly diagnostics?: readonly CodegenDiagnostic[];
  readonly message: string;
  readonly path?: string;
}> {}

export interface MappingResult<Schema> {
  readonly diagnostics: readonly CodegenDiagnostic[];
  readonly schema: Schema;
}

export interface GeneratedFile {
  readonly content: string;
  /** Slash-separated relative path under the consumer's output directory. */
  readonly path: string;
}

export interface GenerationResult {
  readonly artifacts: readonly GeneratedFile[];
  readonly diagnostics: readonly CodegenDiagnostic[];
}

export interface ApplicationMapper<Input, Output, Options, E = never, R = never> {
  readonly map: (schema: Input, options: Options) => Effect.Effect<MappingResult<Output>, E, R>;
}

export interface Generator<Schema, Options, E = never, R = never> {
  readonly generate: (schema: Schema, options: Options) => Effect.Effect<GenerationResult, E, R>;
}

/** Programmatic plugin contract. A dynamically exported mapper supplies its own services. */
export interface MapperPlugin<
  Input,
  Output,
  Options,
  E = never,
  R = never,
> extends ApplicationMapper<Input, Output, Options, E, R> {
  readonly decodeInput: (value: unknown) => Effect.Effect<Input, E, R>;
  readonly decodeOptions: (value: unknown) => Effect.Effect<Options, E, R>;
  readonly descriptor: MapperDescriptor;
}

/** Programmatic plugin contract. A dynamically exported generator supplies its own services. */
export interface GeneratorPlugin<Schema, Options, E = never, R = never> extends Generator<
  Schema,
  Options,
  E,
  R
> {
  readonly decodeInput: (
    value: unknown,
    contract: ApplicationContract,
  ) => Effect.Effect<Schema, E, R>;
  readonly decodeOptions: (value: unknown) => Effect.Effect<Options, E, R>;
  readonly descriptor: GeneratorDescriptor;
}
