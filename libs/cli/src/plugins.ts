import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Data, Effect } from "effect";
import { resolve as resolveModule } from "import-meta-resolve";

import {
  decodeGeneratorPlugin,
  decodeMapperPlugin,
  normalizeManagedSchemaRules,
} from "@uncutsql/core";
import type { Dialect, LanguageService, MigrationExecutor } from "@uncutsql/core";

import { parseJsonc } from "./json.ts";
import { ConfigurationError, validateManagedSchemas } from "./shared-config.ts";
import type { PluginSelection } from "./shared-config.ts";

export class PluginError extends Data.TaggedError("PluginError")<{ readonly message: string }> {}
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object";
const exportNames = {
  dialect: "dialect",
  driver: "executor",
  generator: "generator",
  mapper: "mapper",
} as const;

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

// Resolves a plugin specifier exactly as every loader does: file: URLs, paths
// relative or absolute to the selection directory, and bare packages.
const moduleUrl = ({ directory, specifier }: PluginSelection): string =>
  specifier.startsWith("file:")
    ? specifier
    : isAbsolute(specifier) || specifier.startsWith(".")
      ? pathToFileURL(resolve(directory, specifier)).href
      : resolveModule(specifier, pathToFileURL(resolve(directory, "package.json")).href);

const experimentalPlugins = "https://github.com/cahnory/uncutsql#experimental-plugins";

const invalid = (message: string) => Effect.fail(new PluginError({ message }));

// ADR 0040: an experimental plugin loads only when the project accepts it by its declared name.
// A stable plugin ignores the acceptance, whatever it names.
const checkExperimental = (
  kind: "dialect" | "driver",
  adapter: Record<string, unknown>,
  accepted: string | undefined,
) => {
  if (adapter.experimental === undefined || adapter.experimental === false) {
    return Effect.void;
  }
  if (adapter.experimental !== true) {
    return invalid("Adapter experimental must be a boolean");
  }
  const { name } = adapter;
  if (typeof name !== "string" || !name.trim()) {
    return invalid("Adapter declares experimental without a nonempty name");
  }
  if (accepted === name) {
    return Effect.void;
  }
  const key = kind === "dialect" ? "experimentalDialect" : "experimentalDriver";
  const quoted = JSON.stringify(name);
  return invalid(
    [
      `the ${quoted} ${kind} is experimental: its coverage is partial and it can break between releases.`,
      ...(accepted === undefined
        ? []
        : [`${key} accepts ${JSON.stringify(accepted)}, not ${quoted}.`]),
      `To use it anyway, add "${key}": ${quoted} to the configuration or pass --experimental-${kind} ${name}.`,
      `See ${experimentalPlugins}`,
    ].join("\n"),
  );
};

/** Fails with the bare reason; callers say which plugin it is about. */
const validateExport = (
  module: unknown,
  kind: keyof typeof exportNames,
  selection: PluginSelection,
): Effect.Effect<unknown, PluginError> => {
  const exportName = exportNames[kind];
  const exported = record(module) ? (module[exportName] ?? module.default) : undefined;
  if (kind === "mapper" || kind === "generator") {
    return exported === undefined
      ? invalid(`Module must provide a named ${exportName} export or a default export`)
      : Effect.succeed(exported);
  }
  if (!record(exported)) {
    return invalid(`Module must export ${exportName} or a default adapter`);
  }
  const identity = kind === "dialect" ? "name" : "dialect";
  if (typeof exported[identity] !== "string" || !exported[identity].trim()) {
    return invalid(`Adapter requires a nonempty ${identity}`);
  }
  const methods =
    kind === "dialect"
      ? ["parse", "format", "toDatabaseSchema", "lowerMigration", "encodeMigration"]
      : ["apply", "checkpoint"];
  const missing = methods.find((method) => typeof exported[method] !== "function");
  if (missing !== undefined) {
    return invalid(`Adapter is missing ${missing}()`);
  }
  return Effect.as(checkExperimental(kind, exported, selection.experimental), exported);
};

const loadError = (kind: string, selection: PluginSelection | undefined, cause: unknown) =>
  new PluginError({
    message: `Cannot load ${kind}${selection ? ` ${JSON.stringify(selection.specifier)}` : ""}: ${errorMessage(cause)}`,
  });

const importModule = (selection: PluginSelection, kind: string) =>
  Effect.tryPromise({
    catch: (cause) => loadError(kind, selection, cause),
    try: async (): Promise<unknown> => import(moduleUrl(selection)),
  });

const load = (selection: PluginSelection | undefined, kind: keyof typeof exportNames) =>
  selection === undefined
    ? Effect.fail(loadError(kind, selection, `Select a ${kind} with --${kind} or configuration`))
    : importModule(selection, kind).pipe(
        Effect.flatMap((module) =>
          validateExport(module, kind, selection).pipe(
            Effect.mapError((cause) => loadError(kind, selection, cause)),
          ),
        ),
      );

// The module boundary erases each plugin's private AST/plan types. Both are
// produced and consumed by that same validated adapter. Plugins supply their
// own Effect services before exporting these ready-to-run capabilities.
export const loadDialect = (selection: PluginSelection | undefined) =>
  Effect.map(load(selection, "dialect"), (value) => value as unknown as Dialect<unknown, unknown>);
export const loadDriver = (selection: PluginSelection | undefined) =>
  Effect.map(load(selection, "driver"), (value) => value as unknown as MigrationExecutor);
export const loadMapper = (selection: PluginSelection) =>
  Effect.flatMap(load(selection, "mapper"), decodeMapperPlugin);
export const loadGenerator = (selection: PluginSelection) =>
  Effect.flatMap(load(selection, "generator"), decodeGeneratorPlugin);

/**
 * Post-load validation of `managedSchemas` (ADR 0024 Decision 1), in order: the structure,
 * re-checked here for direct callers (`resolveConfig` validates it early); the dialect's support;
 * and the dialect-required shape from `dialect.managedSchemaRules`, normalized by
 * `normalizeManagedSchemaRules` (default `{ predefined: ["public"], noun: "Schema" }`): the list
 * must be nonempty when the dialect predefines names (a dialect with no predefined names, such
 * as MySQL's connection database, allows `[]`) and must include every predefined name. The
 * dialect cannot be inferred from the specifier, so the dialect-required checks could not run at
 * config time; their messages are the ones `resolveConfig` gave when it ran them.
 */
export const checkManagedSchemas = (
  dialect: Dialect<unknown, unknown>,
  managedSchemas: readonly string[] | undefined,
) =>
  Effect.gen(function* () {
    if (managedSchemas === undefined) {
      return dialect;
    }
    yield* validateManagedSchemas(managedSchemas);
    if (dialect.supportsManagedSchemas !== true) {
      return yield* new ConfigurationError({
        message: `managedSchemas is not supported by the ${dialect.name} dialect yet`,
      });
    }
    const { noun, predefined } = normalizeManagedSchemaRules(dialect.managedSchemaRules);
    if (predefined.length > 0 && managedSchemas.length === 0) {
      const listed = predefined.map((name) => JSON.stringify(name)).join(", ");
      return yield* new ConfigurationError({
        message: `Configuration: managedSchemas cannot be empty: it must include ${listed}`,
      });
    }
    const missing = predefined.filter((name) => !managedSchemas.includes(name));
    if (missing.length > 0) {
      const listed = missing.map((name) => JSON.stringify(name)).join(", ");
      return yield* new ConfigurationError({
        message: `Configuration: managedSchemas must include ${listed}: an unmanaged ${missing.join(", ")} ${noun.toLowerCase()} is not supported yet`,
      });
    }
    return dialect;
  });

export type LoadedDialectModule = { readonly languageService: LanguageService | undefined } & (
  | { readonly dialect: Dialect<unknown, unknown> }
  | { readonly dialectError: PluginError | ConfigurationError }
);

/** Loads both capabilities of one module while keeping language support on dialect failure. */
export const loadDialectModule = (settings: {
  readonly config: { readonly managedSchemas?: readonly string[] };
  readonly dialect: PluginSelection;
}): Effect.Effect<LoadedDialectModule, PluginError> =>
  Effect.gen(function* () {
    const { dialect: selection } = settings;
    const module = yield* importModule(selection, "language service");
    const service = record(module) ? module.languageService : undefined;
    if (service !== undefined && (!record(service) || typeof service.analyze !== "function")) {
      return yield* loadError(
        "language service",
        selection,
        "Module must export languageService with an analyze() function",
      );
    }
    const languageService = service as LanguageService | undefined;
    return yield* validateExport(module, "dialect", selection).pipe(
      Effect.mapError((cause) => loadError("dialect", selection, cause)),
      Effect.map((dialect) => dialect as Dialect<unknown, unknown>),
      Effect.flatMap((dialect) => checkManagedSchemas(dialect, settings.config.managedSchemas)),
      Effect.match({
        onFailure: (dialectError) => ({ dialectError, languageService }),
        onSuccess: (dialect) => ({ dialect, languageService }),
      }),
    );
  });

export type PluginPackage =
  | { readonly path: string }
  | { readonly manifest: string; readonly name: string; readonly version: string };

// `@scope/name/sub` and `name/sub` both name the package without the subpath.
const packageName = (specifier: string) =>
  specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");

/**
 * Where a plugin comes from. A file plugin (a `file:` URL or a path) gives its path relative to
 * the selection directory. A bare specifier gives the nearest `package.json` above the resolved
 * module whose name is the specifier's package, with its version. Resolution is the loaders'.
 */
export const pluginPackage = (
  selection: PluginSelection,
): Effect.Effect<PluginPackage, PluginError> => {
  const failure = (cause: unknown) =>
    new PluginError({
      message: `Cannot resolve ${JSON.stringify(selection.specifier)}: ${errorMessage(cause)}`,
    });
  return Effect.gen(function* () {
    const { specifier } = selection;
    const file = yield* Effect.try({
      catch: failure,
      try: () => fileURLToPath(moduleUrl(selection)),
    });
    if (specifier.startsWith("file:") || isAbsolute(specifier) || specifier.startsWith(".")) {
      return { path: relative(selection.directory, file) };
    }
    const name = packageName(specifier);
    for (let directory = dirname(file); ; directory = dirname(directory)) {
      const manifest = join(directory, "package.json");
      const text = yield* Effect.promise(() => readFile(manifest, "utf8").catch(() => undefined));
      if (text !== undefined) {
        const parsed: unknown = yield* parseJsonc(text).pipe(Effect.mapError(failure));
        if (record(parsed) && parsed.name === name) {
          if (typeof parsed.version !== "string") {
            return yield* failure(`${manifest} has no version`);
          }
          return { manifest, name, version: parsed.version };
        }
      }
      if (directory === dirname(directory)) {
        return yield* failure(`no package.json named ${name} above ${file}`);
      }
    }
  });
};
