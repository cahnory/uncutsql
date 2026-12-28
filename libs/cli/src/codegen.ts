import type { Readable } from "node:stream";

import { Effect } from "effect";

import {
  CodegenError,
  generate,
  mapProfiles,
  validateApplicationCompatibility,
} from "@uncutsql/core";
import type {
  CodegenDiagnostic,
  Dialect,
  DynamicMapperPlugin,
  GeneratedFile,
  MappingResult,
} from "@uncutsql/core";

import { resolveConfig } from "./config.ts";
import { loadGenerator, loadMapper } from "./plugins.ts";
import type { PluginError } from "./plugins.ts";
import { loadConfiguredDialect, readSchemaWith, toDesiredSchema } from "./schema-input.ts";
import type { InputError } from "./schema-input.ts";
import type { ConfigurationError } from "./shared-config.ts";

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

const requireSemanticResolver = (dialect: Dialect<unknown, unknown>) => {
  const resolve = dialect.resolveSemanticSchema;
  return typeof resolve === "function"
    ? Effect.succeed(resolve.bind(dialect))
    : Effect.fail(
        new CodegenError({
          code: "missing-semantic-resolver",
          message: `Dialect ${JSON.stringify(dialect.name)} does not support semantic schema resolution. Select a dialect with resolveSemanticSchema().`,
        }),
      );
};

/** Runs the dialect's conversion and semantic resolution on its parsed schema. */
export const resolveConfiguredSchema = (
  dialect: Dialect<unknown, unknown>,
  ast: unknown,
  managedSchemas: readonly string[] | undefined,
) =>
  Effect.gen(function* () {
    const resolve = yield* requireSemanticResolver(dialect);
    const context = describe({ name: dialect.name, stage: "dialect" });
    const database = yield* toDesiredSchema(dialect, ast, managedSchemas).pipe(
      Effect.mapError(contextualize(context, "schema-conversion-failed")),
    );
    return yield* resolve(database).pipe(
      Effect.mapError(contextualize(context, "semantic-resolution-failed")),
    );
  });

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
    // Report missing semantic support before loading generators or reading SQL.
    yield* requireSemanticResolver(dialect);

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
    const semantic = yield* resolveConfiguredSchema(dialect, ast, config.config.managedSchemas);
    const diagnostics: CodegenWorkflowDiagnostic[] = [];
    yield* collectDiagnostics(diagnostics, dialectSource, semantic.diagnostics);

    const mapped = new Map<string, MappingResult<unknown>>();
    // Map on first use to preserve plugin invocation, diagnostic and failure order.
    const outputs = yield* Effect.forEach(
      generators,
      ({ generator, mapper, mapperSource, profile, settings, source }) =>
        Effect.gen(function* () {
          let mapping = mapped.get(settings.mapper);
          if (mapping === undefined) {
            const [entry] = yield* mapProfiles(semantic.schema, [
              { mapper, name: settings.mapper, options: profile.options },
            ]);
            const { result } = entry!;
            if ("error" in result) {
              return yield* contextualize(describe(mapperSource), "mapping-failed")(result.error);
            }
            yield* collectDiagnostics(diagnostics, mapperSource, result.diagnostics);
            mapped.set(settings.mapper, result);
            mapping = result;
          }
          const [generated] = yield* generate({ mapper, name: settings.mapper, result: mapping }, [
            { generator, name: source.name, options: settings.options },
          ]).pipe(
            Effect.mapError(({ error, stage }) =>
              (stage === "compatibility"
                ? contextualize(
                    `${describe(source)} using ${describe(mapperSource)}`,
                    "incompatible-contract",
                  )
                : contextualize(describe(source), "generation-failed"))(error),
            ),
          );
          const { result } = generated!;
          yield* collectDiagnostics(diagnostics, source, result.diagnostics);
          return { artifacts: result.artifacts, generator: source.name, output: settings.output };
        }),
    );
    return { diagnostics, outputs };
  });
