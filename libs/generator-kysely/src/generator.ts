import { Effect, Schema } from "effect";

import {
  artifactPathSchema,
  CodegenError,
  decodeGenerationResult,
  validateApplicationCompatibility,
} from "@uncutsql/core";
import type { GeneratorPlugin } from "@uncutsql/core";
import {
  decodeTypeScriptApplicationSchema,
  typeScriptApplicationContract,
} from "@uncutsql/typescript";
import type { TypeScriptApplicationSchema } from "@uncutsql/typescript";

import { renderDatabaseModule } from "./database-module.ts";

const options = Schema.Struct({
  fileName: Schema.optionalKey(artifactPathSchema),
});
const decodeOptions = Schema.decodeUnknownEffect(options, { onExcessProperty: "error" });
const input = {
  id: typeScriptApplicationContract.id,
  versions: [typeScriptApplicationContract.version],
} as const;

export const generator: GeneratorPlugin<
  TypeScriptApplicationSchema,
  { readonly fileName?: string },
  CodegenError
> = {
  decodeInput: (value, contract) =>
    Effect.flatMap(validateApplicationCompatibility(contract, input), () =>
      decodeTypeScriptApplicationSchema(value),
    ),
  decodeOptions: (value) =>
    decodeOptions(value === undefined ? {} : value).pipe(
      Effect.mapError(
        (cause) =>
          new CodegenError({
            cause,
            code: "invalid-options",
            message: `Invalid Kysely generator options: ${cause.message}`,
          }),
      ),
    ),
  descriptor: { input, name: "kysely" },
  generate: (schema, { fileName = "database.ts" }) =>
    Effect.try({
      catch: (cause) =>
        cause instanceof CodegenError
          ? cause
          : new CodegenError({
              cause,
              code: "generation-failed",
              message: String(cause),
            }),
      try: () => {
        const diagnostics = [...schema.diagnostics];
        const error = diagnostics.find(({ severity }) => severity === "error");
        if (error) {
          throw new CodegenError({ code: error.code, diagnostics, message: error.message });
        }
        for (const relation of schema.relations) {
          if (relation.status === "mapped") {
            continue;
          }
          const { identity } = relation;
          if (
            schema.diagnostics.some(({ subjects }) =>
              subjects.some(
                (subject) =>
                  subject.kind === "relation" &&
                  subject.identity.catalog === identity.catalog &&
                  subject.identity.schema === identity.schema &&
                  subject.identity.name === identity.name,
              ),
            )
          ) {
            continue;
          }
          diagnostics.push({
            code: "kysely-omitted-relation",
            message: `Omitted ${relation.status} ${relation.kind} ${JSON.stringify(relation.name)}.`,
            severity: "warning",
            subjects: [{ identity, kind: "relation" }],
          });
        }
        return {
          artifacts: [{ content: renderDatabaseModule(schema), path: fileName }],
          diagnostics,
        };
      },
    }).pipe(Effect.flatMap(decodeGenerationResult)),
};
