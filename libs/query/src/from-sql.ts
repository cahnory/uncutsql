// The graph schema of a SQL script: replayed by a dialect, read through the TypeScript mapper.
import { Effect } from "effect";

import type { Dialect } from "@uncutsql/core";
import type { mapper as typeScriptMapper, TypeScriptMapperOptions } from "@uncutsql/typescript";

import { graphDefaults } from "./profile.ts";
import { GraphSchemaError, graphSchemaOf } from "./schema.ts";
import { sqlDialects } from "./schema.ts";
import type { GraphSchema, GraphSchemaDiagnostic } from "./schema.ts";

export interface GraphSchemaOptions {
  /**
   * A @uncutsql/typescript profile: the representation of each column (`bigint` integers, `Date`
   * timestamps, branded keys, literal unions), as the generators give it.
   */
  readonly typescript?: TypeScriptMapperOptions;
}

type SqlDialectOf<Ast, E extends Error, R, SE extends Error, SR> = Pick<
  Dialect<Ast, unknown, E, R, SE, SR>,
  "name" | "parse" | "resolveSemanticSchema" | "toDatabaseSchema"
>;

type Derived = {
  readonly diagnostics: readonly GraphSchemaDiagnostic[];
  readonly schema: GraphSchema;
};

/**
 * The graph schema of a SQL script, replayed by a dialect: a schema file, or migrations
 * concatenated in order. SQL stays the source of truth: nothing is declared beside it. The
 * TypeScript mapper it reads the facts through is loaded when it runs, not with the package: it
 * brings the TypeScript compiler, which an application that only runs definitions never needs.
 */
export const graphSchemaFromSql = <Ast, E extends Error, R, SE extends Error, SR>(
  dialect: SqlDialectOf<Ast, E, R, SE, SR>,
  sql: string,
  options: GraphSchemaOptions = {},
): Effect.Effect<Derived, E | GraphSchemaError | SE, R | SR> =>
  Effect.flatMap(
    Effect.promise(() => import("@uncutsql/typescript")),
    ({ mapper }) => graphSchemaWith(mapper, dialect, sql, options),
  );

/** `graphSchemaFromSql` with the mapper given: the tests load it once, and run it synchronously. */
export const graphSchemaWith = <Ast, E extends Error, R, SE extends Error, SR>(
  mapper: typeof typeScriptMapper,
  dialect: SqlDialectOf<Ast, E, R, SE, SR>,
  sql: string,
  options: GraphSchemaOptions = {},
): Effect.Effect<Derived, E | GraphSchemaError | SE, R | SR> =>
  Effect.gen(function* () {
    const resolve = dialect.resolveSemanticSchema;
    if (resolve === undefined) {
      return yield* new GraphSchemaError({
        message: "the dialect does not resolve semantic facts: the graph needs them",
      });
    }
    if (!sqlDialects.some((known) => known === dialect.name)) {
      return yield* new GraphSchemaError({
        message: `the graph compiles for ${sqlDialects.join(" and ")}, not for '${dialect.name}'`,
      });
    }
    const structural = yield* dialect.toDatabaseSchema(yield* dialect.parse(sql));
    const semantic = yield* resolve(structural);
    // The graph reads the facts through the TypeScript mapper, as codegen does (ADR 0059). Without
    // a profile, no brand and no representation: the values as JSON gives them.
    const profile = options.typescript ?? { branding: false };
    const mapped = yield* mapper
      .map(semantic.schema, {
        ...profile,
        types: { ...profile.types, byKind: { ...graphDefaults, ...profile.types?.byKind } },
      })
      .pipe(
        Effect.mapError(
          (cause) => new GraphSchemaError({ message: `the TypeScript mapping: ${cause.message}` }),
        ),
      );
    const graph = graphSchemaOf(mapped.schema, { reads: options.typescript !== undefined });
    if (graph instanceof GraphSchemaError) {
      return yield* graph;
    }
    return graph;
  });
