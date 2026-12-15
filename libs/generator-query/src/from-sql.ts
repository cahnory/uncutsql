// The graph schema of a SQL script: replayed by a dialect, read through the TypeScript mapper.
import { Effect } from "effect";

import type { Dialect } from "@uncutsql/core";
import type { mapper, TypeScriptMapperOptions } from "@uncutsql/typescript";

import { sqlDialects } from "./graph.ts";
import type { DerivedGraphSchema } from "./graph.ts";
import { graphDefaults } from "./profile.ts";
import { GraphSchemaError, graphSchemaOf } from "./schema.ts";

export interface GraphSchemaOptions {
  /**
   * The `mapper` of `@uncutsql/typescript`, which the facts are read through: given by the
   * caller, as a project's configuration gives it to the CLI, so the generator reads the contract
   * alone and never runs a mapper of its own.
   */
  readonly mapper: Pick<typeof mapper, "map">;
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

/**
 * The graph schema of a SQL script, replayed by a dialect: a schema file, or migrations
 * concatenated in order. SQL stays the source of truth: nothing is declared beside it. The facts
 * are read through the TypeScript mapper, as codegen reads them (ADR 0059).
 */
export const graphSchemaFromSql = <Ast, E extends Error, R, SE extends Error, SR>(
  dialect: SqlDialectOf<Ast, E, R, SE, SR>,
  sql: string,
  options: GraphSchemaOptions,
): Effect.Effect<DerivedGraphSchema, E | GraphSchemaError | SE, R | SR> =>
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
    const mapped = yield* options.mapper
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
