import type { Effect } from "effect";

import type { decodeDatabaseSchema, diffDatabases } from "../src/index.ts";
import type {
  DatabaseExternals,
  Dialect,
  ExternalUse,
  MigrationSource,
  SchemaDiffError,
  SchemaModelError,
} from "../src/index.ts";
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<A extends true> = A;
type _Errors = Assert<Equal<Effect.Error<ReturnType<typeof diffDatabases>>, SchemaDiffError>>;
type _Services = Assert<Equal<Effect.Services<ReturnType<typeof diffDatabases>>, never>>;

type _ModelErrors = Assert<
  Equal<Effect.Error<ReturnType<typeof decodeDatabaseSchema>>, SchemaModelError>
>;
type _ModelServices = Assert<
  Equal<Effect.Services<ReturnType<typeof decodeDatabaseSchema>>, never>
>;

type _ExternalUseCallback = Assert<
  Equal<
    NonNullable<Parameters<Dialect<unknown, unknown>["toDatabaseSchema"]>[2]>["onExternalUse"],
    ((use: ExternalUse) => void) | undefined
  >
>;
type _SourceExternals = Assert<Equal<MigrationSource["externals"], DatabaseExternals | undefined>>;
type _SourceDown = Assert<
  Equal<
    MigrationSource["down"],
    | { readonly externals?: DatabaseExternals; readonly sql: string }
    | { readonly reason: string; readonly text: string }
  >
>;
type _DownExternals = Assert<
  Equal<
    Extract<MigrationSource["down"], { readonly sql: string }>["externals"],
    DatabaseExternals | undefined
  >
>;
