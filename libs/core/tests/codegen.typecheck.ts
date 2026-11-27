import { Context, Effect } from "effect";

import type {
  ApplicationMapper,
  GenerationResult,
  Generator,
  MappingResult,
  SemanticDatabaseSchema,
} from "@uncutsql/core";

class MapperService extends Context.Service<MapperService, { readonly label: string }>()(
  "core/tests/MapperService",
) {}
class GeneratorService extends Context.Service<GeneratorService, { readonly extension: string }>()(
  "core/tests/GeneratorService",
) {}

type MappedSchema = { readonly label: string };
type MapperFailure = { readonly _tag: "MappingFailed" };
type GeneratorFailure = { readonly _tag: "GenerationFailed" };

declare const mapper: ApplicationMapper<
  SemanticDatabaseSchema,
  MappedSchema,
  { readonly prefix: string },
  MapperFailure,
  MapperService
>;
declare const generator: Generator<
  MappedSchema,
  { readonly fileName: string },
  GeneratorFailure,
  GeneratorService
>;
declare const schema: SemanticDatabaseSchema;

const mapped = mapper.map(schema, { prefix: "app" });
const composed = Effect.flatMap(mapped, ({ schema }) =>
  generator.generate(schema, { fileName: "index.txt" }),
);

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<A extends true> = A;
type _Mapped = Assert<Equal<Effect.Success<typeof mapped>, MappingResult<MappedSchema>>>;
type _Generated = Assert<Equal<Effect.Success<typeof composed>, GenerationResult>>;
type _Errors = Assert<Equal<Effect.Error<typeof composed>, MapperFailure | GeneratorFailure>>;
type _Services = Assert<Equal<Effect.Services<typeof composed>, MapperService | GeneratorService>>;
