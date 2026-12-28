import { Effect, Schema } from "effect";
import type { Result } from "effect";

import {
  artifactPathSchema,
  CodegenError,
  decodeGenerationResult,
  validateApplicationCompatibility,
} from "@uncutsql/core";
import type { GeneratorPlugin } from "@uncutsql/core";

import { decodeTypeScriptApplicationSchema } from "./decode-schema.ts";
import { typeScriptApplicationContract } from "./schema.ts";
import type { TypeScriptApplicationSchema, TypeScriptTable } from "./schema.ts";

/**
 * A virtual table that SQLite only reads (`dbstat`, `fts5vocab`): no column can be inserted or
 * updated (ADR 0077 Decision 12.3). A table of another kind keeps its insert and update types.
 */
export const isReadOnlyRelation = ({ columns, kind }: TypeScriptTable): boolean =>
  kind === "virtualTable" &&
  columns.every(({ insert, update }) => !insert.allowed && !update.allowed);

const options = Schema.Struct({
  fileName: Schema.optionalKey(artifactPathSchema),
});
const decodeOptions = Schema.decodeUnknownEffect(options, { onExcessProperty: "error" });
const input = {
  id: typeScriptApplicationContract.id,
  versions: [typeScriptApplicationContract.version],
} as const;

/** Build a single-file generator for the versioned TypeScript application contract. */
export const makeTypeScriptFileGenerator = ({
  defaultFileName,
  displayName,
  name,
  render,
}: {
  readonly defaultFileName: string;
  readonly displayName: string;
  readonly name: string;
  readonly render: (schema: TypeScriptApplicationSchema) => Result.Result<string, CodegenError>;
}): GeneratorPlugin<TypeScriptApplicationSchema, { readonly fileName?: string }, CodegenError> => ({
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
            message: `Invalid ${displayName} generator options: ${cause.message}`,
          }),
      ),
    ),
  descriptor: { input, name },
  generate: (schema, { fileName = defaultFileName }) =>
    Effect.gen(function* () {
      const diagnostics = [...schema.diagnostics];
      const error = diagnostics.find(({ severity }) => severity === "error");
      if (error) {
        return yield* new CodegenError({ code: error.code, diagnostics, message: error.message });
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
          code: `${name}-omitted-relation`,
          message: `Omitted ${relation.status} ${relation.kind} ${JSON.stringify(relation.name)}.`,
          severity: "warning",
          subjects: [{ identity, kind: "relation" }],
        });
      }
      // The TypeScript compiler API can still throw on a node it refuses.
      const rendered = yield* Effect.try({
        catch: (cause) =>
          new CodegenError({ cause, code: "generation-failed", message: String(cause) }),
        try: () => render(schema),
      });
      const content = yield* Effect.fromResult(rendered);
      return yield* decodeGenerationResult({
        artifacts: [{ content, path: fileName }],
        diagnostics,
      });
    }),
});
