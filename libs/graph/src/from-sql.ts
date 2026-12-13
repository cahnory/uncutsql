// The graph schema of a SQL script: replayed by a dialect, then given a profile's representations.
import { Effect } from "effect";

import type { Dialect } from "@uncutsql/core";
import type { TypeScriptMapperOptions } from "@uncutsql/typescript";

import { applyProfile } from "./profile.ts";
import { GraphSchemaError, graphSchemaOf } from "./schema.ts";
import type { GraphSchema, GraphSchemaDiagnostic, SqlDialect } from "./schema.ts";

export interface GraphSchemaOptions {
  /**
   * A @uncutsql/typescript profile: the representation of each column (`bigint` integers, `Date`
   * timestamps, branded keys, literal unions), as the generators give it.
   */
  readonly typescript?: TypeScriptMapperOptions;
}

const sqlDialects: readonly SqlDialect[] = ["postgresql", "sqlite"];

/**
 * The graph schema of a SQL script, replayed by a dialect: a schema file, or migrations
 * concatenated in order. SQL stays the source of truth: nothing is declared beside it.
 */
export const graphSchemaFromSql = <Ast, E extends Error, R, SE extends Error, SR>(
  dialect: Pick<
    Dialect<Ast, unknown, E, R, SE, SR>,
    "name" | "parse" | "resolveSemanticSchema" | "toDatabaseSchema"
  >,
  sql: string,
  options: GraphSchemaOptions = {},
): Effect.Effect<
  { readonly diagnostics: readonly GraphSchemaDiagnostic[]; readonly schema: GraphSchema },
  E | GraphSchemaError | SE,
  R | SR
> =>
  Effect.gen(function* () {
    const resolve = dialect.resolveSemanticSchema;
    if (resolve === undefined) {
      return yield* new GraphSchemaError({
        message: "the dialect does not resolve semantic facts: the graph needs them",
      });
    }
    const name = sqlDialects.find((known) => known === dialect.name);
    if (name === undefined) {
      return yield* new GraphSchemaError({
        message: `the graph compiles for ${sqlDialects.join(" and ")}, not for '${dialect.name}'`,
      });
    }
    const structural = yield* dialect.toDatabaseSchema(yield* dialect.parse(sql));
    const semantic = yield* resolve(structural);
    const graph = graphSchemaOf(name, structural, semantic.schema);
    if (options.typescript === undefined) {
      return graph;
    }
    const profiled = yield* applyProfile(graph.schema, semantic.schema, options.typescript);
    return {
      diagnostics: [...graph.diagnostics, ...profiled.diagnostics],
      schema: profiled.schema,
    };
  });
