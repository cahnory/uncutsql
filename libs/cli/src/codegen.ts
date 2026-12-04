import type { Readable } from "node:stream";

import { Effect } from "effect";

import { CodegenError, validateApplicationCompatibility } from "@uncutsql/core";
import type {
  CodegenDiagnostic,
  DynamicMapperPlugin,
  GeneratedFile,
  MappingResult,
} from "@uncutsql/core";

import { resolveConfig } from "./config.ts";
import type { ConfigurationError } from "./config.ts";
import { loadGenerator, loadMapper } from "./plugins.ts";
import type { PluginError } from "./plugins.ts";
import { loadConfiguredDialect, readSchemaWith, toDesiredSchema } from "./schema-input.ts";
import type { InputError } from "./schema-input.ts";

export interface CodegenOptions {
  readonly config?: string | undefined;
  readonly dialect?: string | undefined;
  /** Accepts the experimental dialect with this name, as `--experimental-dialect` (ADR 0040). */
  readonly experimentalDialect?: string | undefined;
  readonly generator?: string | undefined;
  readonly schema?: string | undefined;
}

interface DiagnosticSource {
  readonly name: string;
  readonly stage: "dialect" | "generator" | "mapper";
}

export type CodegenWorkflowDiagnostic = CodegenDiagnostic & DiagnosticSource;

export interface GeneratedOutput {
  readonly artifacts: readonly GeneratedFile[];
  readonly generator: string;
  readonly output: string;
}

export interface CodegenWorkflowResult {
  readonly diagnostics: readonly CodegenWorkflowDiagnostic[];
  readonly outputs: readonly GeneratedOutput[];
}

export const describe = ({ name, stage }: DiagnosticSource) =>
  `${stage === "mapper" ? "Mapper profile" : stage === "generator" ? "Generator" : "Dialect"} ${JSON.stringify(name)}`;

const contextualize = (context: string, code: string) => (cause: Error) => {
  const pluginError = cause instanceof CodegenError ? cause : undefined;
  return new CodegenError({
    ...(pluginError?.diagnostics === undefined ? {} : { diagnostics: pluginError.diagnostics }),
    ...(pluginError?.path === undefined ? {} : { path: pluginError.path }),
    cause,
    code: pluginError?.code ?? code,
    message: `${context}: ${cause.message}`,
  });
};

const collectDiagnostics = (
  target: CodegenWorkflowDiagnostic[],
  source: DiagnosticSource,
  diagnostics: readonly CodegenDiagnostic[],
) => {
  const error = diagnostics.find((item) => item.severity === "error");
  if (error !== undefined) {
    return Effect.fail(
      new CodegenError({
        code: error.code,
        diagnostics,
        message: `${describe(source)}: ${error.message}`,
      }),
    );
  }
  for (const item of diagnostics) {
    target.push({ ...item, ...source });
  }
  return Effect.void;
};

/** Read the desired schema and return generated artifacts grouped by configured instance. */
export const generateCode = (
  options: CodegenOptions = {},
  cwd = process.cwd(),
  stdin: Readable = process.stdin,
): Effect.Effect<
  CodegenWorkflowResult,
  CodegenError | ConfigurationError | InputError | PluginError
> =>
  resolveConfig(options, cwd).pipe(
    Effect.flatMap((config) => generateConfiguredCode(config, options.generator, stdin)),
  );

export const generateConfiguredCode = (
  config: Effect.Success<ReturnType<typeof resolveConfig>>,
  selection?: string,
  stdin: Readable = process.stdin,
) =>
  Effect.gen(function* () {
    const entries = Object.entries(config.generators);
    const selected =
      selection === undefined ? entries : entries.filter(([name]) => name === selection);
    if (!selected.length) {
      return yield* new CodegenError(
        selection === undefined
          ? { code: "empty-selection", message: "Configure at least one generator." }
          : {
              code: "unknown-generator",
              message: `Unknown generator ${JSON.stringify(selection)}. Configure it under generators or select an existing generator.`,
            },
      );
    }

    const dialect = yield* loadConfiguredDialect(config);
    if (typeof dialect.resolveSemanticSchema !== "function") {
      return yield* new CodegenError({
        code: "missing-semantic-resolver",
        message: `Dialect ${JSON.stringify(dialect.name)} does not support semantic schema resolution. Select a dialect with resolveSemanticSchema().`,
      });
    }

    const mappers = new Map<string, DynamicMapperPlugin>();
    const generators = yield* Effect.forEach(selected, ([name, settings]) =>
      Effect.gen(function* () {
        // Configuration decoding has already validated every profile reference.
        const profile = config.mappers[settings.mapper]!;
        const mapperSource = { name: settings.mapper, stage: "mapper" } as const;
        const source = { name, stage: "generator" } as const;
        let mapper = mappers.get(settings.mapper);
        if (mapper === undefined) {
          mapper = yield* loadMapper(profile.plugin).pipe(
            Effect.mapError(contextualize(describe(mapperSource), "plugin-load-failed")),
          );
          mappers.set(settings.mapper, mapper);
        }
        const generator = yield* loadGenerator(settings.plugin).pipe(
          Effect.mapError(contextualize(describe(source), "plugin-load-failed")),
        );
        yield* validateApplicationCompatibility(
          mapper.descriptor.output,
          generator.descriptor.input,
        ).pipe(
          Effect.mapError(
            contextualize(
              `${describe(source)} using ${describe(mapperSource)}`,
              "incompatible-contract",
            ),
          ),
        );
        return { generator, mapper, mapperSource, profile, settings, source };
      }),
    );

    const ast = yield* readSchemaWith(dialect, config.schema ?? "-", stdin);
    const dialectSource = { name: dialect.name, stage: "dialect" } as const;
    const database = yield* toDesiredSchema(dialect, ast, config.config.managedSchemas).pipe(
      Effect.mapError(contextualize(describe(dialectSource), "schema-conversion-failed")),
    );
    const semantic = yield* dialect
      .resolveSemanticSchema(database)
      .pipe(Effect.mapError(contextualize(describe(dialectSource), "semantic-resolution-failed")));
    const diagnostics: CodegenWorkflowDiagnostic[] = [];
    yield* collectDiagnostics(diagnostics, dialectSource, semantic.diagnostics);

    const mapped = new Map<string, MappingResult<unknown>>();
    const outputs = yield* Effect.forEach(
      generators,
      ({ generator, mapper, mapperSource, profile, settings, source }) =>
        Effect.gen(function* () {
          let mapping = mapped.get(settings.mapper);
          if (mapping === undefined) {
            mapping = yield* mapper
              .map(semantic.schema, profile.options)
              .pipe(Effect.mapError(contextualize(describe(mapperSource), "mapping-failed")));
            yield* collectDiagnostics(diagnostics, mapperSource, mapping.diagnostics);
            mapped.set(settings.mapper, mapping);
          }
          const result = yield* generator
            .generate(mapper.descriptor.output, mapping.schema, settings.options)
            .pipe(Effect.mapError(contextualize(describe(source), "generation-failed")));
          yield* collectDiagnostics(diagnostics, source, result.diagnostics);
          return { artifacts: result.artifacts, generator: source.name, output: settings.output };
        }),
    );
    return { diagnostics, outputs };
  });
