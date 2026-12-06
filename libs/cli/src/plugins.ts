import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Data, Effect } from "effect";
import { resolve as resolveModule } from "import-meta-resolve";

import { decodeGeneratorPlugin, decodeMapperPlugin } from "@uncutsql/core";
import type { Dialect, LanguageService, MigrationExecutor } from "@uncutsql/core";

import { ConfigurationError } from "./config.ts";
import type { PluginSelection } from "./config.ts";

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

// ADR 0040: an experimental plugin loads only when the project accepts it by its declared name.
// A stable plugin ignores the acceptance, whatever it names.
const checkExperimental = (
  kind: "dialect" | "driver",
  adapter: Record<string, unknown>,
  accepted: string | undefined,
) => {
  if (adapter.experimental === undefined || adapter.experimental === false) {
    return;
  }
  if (adapter.experimental !== true) {
    throw new Error("Adapter experimental must be a boolean");
  }
  const { name } = adapter;
  if (typeof name !== "string" || !name.trim()) {
    throw new Error("Adapter declares experimental without a nonempty name");
  }
  if (accepted === name) {
    return;
  }
  const key = kind === "dialect" ? "experimentalDialect" : "experimentalDriver";
  const quoted = JSON.stringify(name);
  throw new Error(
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

const validateExport = (
  module: unknown,
  kind: keyof typeof exportNames,
  selection: PluginSelection,
) => {
  const exportName = exportNames[kind];
  const exported = record(module) ? (module[exportName] ?? module.default) : undefined;
  if (kind === "mapper" || kind === "generator") {
    if (exported === undefined) {
      throw new Error(`Module must provide a named ${exportName} export or a default export`);
    }
    return exported;
  }
  if (!record(exported)) {
    throw new Error(`Module must export ${exportName} or a default adapter`);
  }
  const identity = kind === "dialect" ? "name" : "dialect";
  if (typeof exported[identity] !== "string" || !exported[identity].trim()) {
    throw new Error(`Adapter requires a nonempty ${identity}`);
  }
  const methods =
    kind === "dialect"
      ? ["parse", "format", "toDatabaseSchema", "lowerMigration", "encodeMigration"]
      : ["apply", "checkpoint"];
  for (const method of methods) {
    if (typeof exported[method] !== "function") {
      throw new Error(`Adapter is missing ${method}()`);
    }
  }
  checkExperimental(kind, exported, selection.experimental);
  return exported;
};

const loadError = (kind: string, selection: PluginSelection | undefined, cause: unknown) =>
  new PluginError({
    message: `Cannot load ${kind}${selection ? ` ${JSON.stringify(selection.specifier)}` : ""}: ${errorMessage(cause)}`,
  });

const load = (selection: PluginSelection | undefined, kind: keyof typeof exportNames) =>
  Effect.tryPromise({
    catch: (cause) => loadError(kind, selection, cause),
    try: async () => {
      if (selection === undefined) {
        throw new Error(`Select a ${kind} with --${kind} or configuration`);
      }
      const module: unknown = await import(moduleUrl(selection));
      return validateExport(module, kind, selection);
    },
  });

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

export const checkManagedSchemas = (
  dialect: Dialect<unknown, unknown>,
  managedSchemas: readonly string[] | undefined,
) =>
  managedSchemas === undefined || dialect.supportsManagedSchemas === true
    ? Effect.succeed(dialect)
    : Effect.fail(
        new ConfigurationError({
          message: `managedSchemas is not supported by the ${dialect.name} dialect yet`,
        }),
      );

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
    const { languageService, module } = yield* Effect.tryPromise({
      catch: (cause) => loadError("language service", selection, cause),
      try: async () => {
        const module: unknown = await import(moduleUrl(selection));
        const service = record(module) ? module.languageService : undefined;
        if (service !== undefined && (!record(service) || typeof service.analyze !== "function")) {
          throw new Error("Module must export languageService with an analyze() function");
        }
        return { languageService: service as LanguageService | undefined, module };
      },
    });
    return yield* Effect.try({
      catch: (cause) => loadError("dialect", selection, cause),
      try: () => validateExport(module, "dialect", selection) as Dialect<unknown, unknown>,
    }).pipe(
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
): Effect.Effect<PluginPackage, PluginError> =>
  Effect.tryPromise({
    catch: (cause) =>
      new PluginError({
        message: `Cannot resolve ${JSON.stringify(selection.specifier)}: ${errorMessage(cause)}`,
      }),
    try: async () => {
      const { specifier } = selection;
      const url = moduleUrl(selection);
      const file = fileURLToPath(url);
      if (specifier.startsWith("file:") || isAbsolute(specifier) || specifier.startsWith(".")) {
        return { path: relative(selection.directory, file) };
      }
      const name = packageName(specifier);
      for (let directory = dirname(file); ; directory = dirname(directory)) {
        const manifest = join(directory, "package.json");
        const text = await readFile(manifest, "utf8").catch(() => undefined);
        if (text !== undefined) {
          const parsed: unknown = JSON.parse(text);
          if (record(parsed) && parsed.name === name) {
            if (typeof parsed.version !== "string") {
              throw new Error(`${manifest} has no version`);
            }
            return { manifest, name, version: parsed.version };
          }
        }
        if (directory === dirname(directory)) {
          throw new Error(`no package.json named ${name} above ${file}`);
        }
      }
    },
  });
