// The generator of `uncutsql codegen` that writes the graph schema module of `@uncutsql/query` at
// build time. It reads the TypeScript application contract the project's mapper writes (ADR 0059):
// the representations its mapper decided, and the database's facts it passes through.
import { Effect, Result } from "effect";

import { CodegenError } from "@uncutsql/core";
import type { CodegenDiagnostic, GeneratorPlugin } from "@uncutsql/core";
import { makeTypeScriptFileGenerator } from "@uncutsql/typescript";
import type { TypeScriptApplicationSchema } from "@uncutsql/typescript";

import { renderGraphSchemaModule } from "./schema-module.ts";
import { GraphSchemaError, graphSchemaOf } from "./schema.ts";

/** The graph of the contract, the representations its mapper decided applied. */
const graphOf = (schema: TypeScriptApplicationSchema) => {
  const graph = graphSchemaOf(schema, { reads: true });
  return graph instanceof GraphSchemaError
    ? Result.fail(new CodegenError({ code: "query-dialect", message: graph.message }))
    : Result.succeed(graph);
};

const base = makeTypeScriptFileGenerator({
  defaultFileName: "graph-schema.ts",
  displayName: "query",
  name: "query",
  render: (schema) => Result.map(graphOf(schema), (graph) => renderGraphSchemaModule(graph.schema)),
});

/**
 * Writes `graph-schema.ts`, the module `database(schema)` types its definitions from. Its
 * warnings add the graph's own to the omitted relations: a relation whose name is taken, a
 * representation the graph cannot decode.
 */
export const generator: GeneratorPlugin<
  TypeScriptApplicationSchema,
  { readonly fileName?: string },
  CodegenError
> = {
  ...base,
  generate: (schema, options) =>
    Effect.map(base.generate(schema, options), (result) => {
      const graph = graphOf(schema);
      const own: CodegenDiagnostic[] = Result.isSuccess(graph)
        ? graph.success.diagnostics
            .filter(({ message }) => !message.includes("is left out: only resolved tables"))
            .map(({ message, severity }) => ({
              code: "query-graph",
              message,
              severity,
              subjects: [],
            }))
        : [];
      return { ...result, diagnostics: [...result.diagnostics, ...own] };
    }),
};
