import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { Data, Effect, Exit, Option } from "effect";

import { compareCodePoints } from "@uncutsql/core/utils";

import { hasCode, tryFileSystem } from "./file-system.ts";
import { parseJsonc } from "./json.ts";
import { checkManagedSchemas, loadDialect } from "./plugins.ts";
import { ConfigurationError, invalid, validateManagedSchemas } from "./shared-config.ts";
import type { PluginSelection } from "./shared-config.ts";

// The single definitions live in shared-config.ts, so plugins.ts never imports this module and
// this module may import the plugin loader without a runtime cycle. Re-exported for compatibility.
export { ConfigurationError, validateManagedSchemas };
export type { PluginSelection };

interface MapperConfig {
  readonly options?: unknown;
  readonly plugin: string;
}

interface GeneratorConfig {
  readonly mapper: string;
  readonly options?: unknown;
  /** Output directory, relative to this config. */
  readonly output: string;
  readonly plugin: string;
}

export interface UncutConfig {
  /** JSON Schema location for editor tooling. */
  readonly $schema?: string;
  /** Review decisions file, relative to this config. */
  readonly decisions?: string;
  readonly dialect?: string;
  readonly driver?: string;
  /** Accepts the experimental dialect with this name (ADR 0040). Ignored for a stable dialect. */
  readonly experimentalDialect?: string;
  /** Accepts the experimental driver with this name (ADR 0040). Ignored for a stable driver. */
  readonly experimentalDriver?: string;
  readonly generators?: Readonly<Record<string, GeneratorConfig>>;
  /**
   * Catalog names of the schemas UncutSQL manages, case-sensitive; an explicit list is
   * authoritative. Without it: the dialect's predefined names plus the schemas the schema files
   * create. Only the structure (a list of nonempty, unique names) is validated at config time;
   * the dialect validates the list after load: PostgreSQL requires `public`, while MySQL allows
   * `[]` and uses `Database` diagnostics. MySQL's connection database is always managed and unlisted.
   */
  readonly managedSchemas?: readonly string[];
  readonly mappers?: Readonly<Record<string, MapperConfig>>;
  /** Directory containing numbered migrations and the lock, relative to this config. */
  readonly migrations?: string;
  /** Schema file or directory of *.uncut.sql files, relative to this config. */
  readonly schema?: string;
}
export const defineConfig = <T extends UncutConfig>(config: T): T => config;
export class UsageError extends Data.TaggedError("UsageError")<{
  readonly message: string;
  readonly usage?: string | undefined;
}> {}
export const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const configRecord = (value: unknown): value is Record<string, unknown> => {
  if (!record(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
};

const nonemptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const codegenFields = {
  generators: ["plugin", "mapper", "output"],
  mappers: ["plugin"],
} as const;

const validateCodegenEntries = <K extends keyof typeof codegenFields>(key: K, value: unknown) =>
  Effect.gen(function* () {
    if (!configRecord(value)) {
      return yield* invalid(`${key} must be an object`);
    }
    const fields: readonly string[] = codegenFields[key];
    for (const [name, entry] of Object.entries(value)) {
      const location = `${key}[${JSON.stringify(name)}]`;
      if (!nonemptyString(name)) {
        return yield* invalid(`${location} must have a nonempty name`);
      }
      if (!configRecord(entry)) {
        return yield* invalid(`${location} must be an object`);
      }
      for (const field of Object.keys(entry)) {
        if (field !== "options" && !fields.includes(field)) {
          return yield* invalid(`Unknown configuration option: ${location}.${field}`);
        }
      }
      for (const field of fields) {
        if (
          !Object.prototype.propertyIsEnumerable.call(entry, field) ||
          !nonemptyString(entry[field])
        ) {
          return yield* invalid(`${location}.${field} must be a nonempty string`);
        }
      }
    }
    return value as NonNullable<UncutConfig[K]>;
  });

const stringFields = [
  "$schema",
  "dialect",
  "driver",
  "experimentalDialect",
  "experimentalDriver",
  "schema",
  "migrations",
  "decisions",
];
const validate = (value: unknown) =>
  Effect.gen(function* () {
    if (!record(value)) {
      return yield* invalid("Expected a configuration object");
    }
    let mappers: UncutConfig["mappers"];
    let generators: UncutConfig["generators"];
    for (const [key, field] of Object.entries(value)) {
      if (key === "mappers") {
        mappers = yield* validateCodegenEntries(key, field);
        continue;
      }
      if (key === "generators") {
        generators = yield* validateCodegenEntries(key, field);
        continue;
      }
      if (key === "managedSchemas") {
        yield* validateManagedSchemas(field);
        continue;
      }
      if (!stringFields.includes(key)) {
        return yield* invalid(`Unknown configuration option: ${key}`);
      }
      if (!nonemptyString(field)) {
        return yield* invalid(`${key} must be a nonempty string`);
      }
    }
    for (const [name, { mapper }] of Object.entries(generators ?? {})) {
      if (mappers === undefined || !Object.prototype.propertyIsEnumerable.call(mappers, mapper)) {
        return yield* invalid(
          `generators[${JSON.stringify(name)}].mapper references unknown profile ${JSON.stringify(mapper)}`,
        );
      }
    }
    return { config: value as UncutConfig, generators, mappers };
  });

export type DecisionWriterFlag = "--write-decisions" | "--rewrite-decisions" | "--merge-decisions";

export interface ConfigSource {
  manifest: boolean;
  path: string;
  text: string;
}

const configNames = [
  ".uncutsqlrc.json",
  ".uncutsqlrc.jsonc",
  "uncutsql.config.json",
  "uncutsql.config.jsonc",
  "uncutsql.config.js",
  "uncutsql.config.cjs",
  "uncutsql.config.mjs",
  "uncutsql.config.ts",
  "uncutsql.config.cts",
  "uncutsql.config.mts",
];

const failureMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** Whether a configuration file is read as JSON (JSONC: comments and trailing commas allowed). */
export const isJsonConfig = (path: string) => /\.jsonc?$/.test(path);

const parseJson = (text: string) =>
  parseJsonc(text).pipe(
    Effect.mapError(
      (cause) => new ConfigurationError({ message: `Configuration: ${failureMessage(cause)}` }),
    ),
  );

/** Lists the files of `cwd` that hold a project configuration, unrelated JSON files skipped. */
export const discoverInitConfigs = (cwd: string) =>
  Effect.gen(function* () {
    const entries = yield* tryFileSystem(() => readdir(cwd, { withFileTypes: true })).pipe(
      Effect.mapError(({ message }) => new ConfigurationError({ message })),
    );
    const files = new Set(
      entries
        .filter((entry) => entry.isFile() || entry.isSymbolicLink())
        .map((entry) => entry.name),
    );
    const found = configNames.filter((name) => files.has(name));
    for (const name of [...files].sort(compareCodePoints)) {
      if (!isJsonConfig(name) || configNames.includes(name)) {
        continue;
      }
      // Unrelated JSON files need not be readable project configurations.
      const value = yield* tryFileSystem(() => readFile(resolve(cwd, name), "utf8")).pipe(
        Effect.flatMap(parseJson),
        Effect.option,
      );
      if (Option.isNone(value) || !record(value.value)) {
        continue;
      }
      const document = value.value;
      if (name === "package.json") {
        if ("uncutsql" in document) {
          found.unshift(name);
        }
      } else if (
        [
          "dialect",
          "driver",
          "experimentalDialect",
          "experimentalDriver",
          "schema",
          "migrations",
          "decisions",
          "managedSchemas",
          "mappers",
          "generators",
        ].some((key) => key in document) &&
        Exit.isSuccess(yield* Effect.exit(validate(document)))
      ) {
        found.push(name);
      }
    }
    return found;
  });

/**
 * Structural resolution only: reads and shape-checks the configuration, without loading any
 * plugin. The dialect-required `managedSchemas` shape is not validated here. Init and editor
 * discovery resolve structurally on purpose (see prompts/init.ts and the editor's
 * projectConfig.ts); every other path uses the validated default `resolveConfig`.
 */
export const resolveStructuralConfig = (
  options: {
    config?: string | undefined;
    decisions?: string | undefined;
    dialect?: string | undefined;
    driver?: string | undefined;
    experimentalDialect?: string | undefined;
    experimentalDriver?: string | undefined;
    migrations?: string | undefined;
    schema?: string | undefined;
  },
  cwd: string,
  allowNewConfig = false,
) =>
  Effect.gen(function* () {
    const read = (path: string) =>
      tryFileSystem(() => readFile(path, "utf8")).pipe(
        Effect.catchIf(hasCode("ENOENT"), () => Effect.succeed(undefined)),
        Effect.mapError(
          ({ message }) => new ConfigurationError({ message: `Configuration: ${message}` }),
        ),
      );
    const load = (path: string, text: string) =>
      isJsonConfig(path)
        ? Effect.flatMap(parseJson(text), validate)
        : Effect.tryPromise({
            catch: (cause) =>
              new ConfigurationError({ message: `Configuration: ${failureMessage(cause)}` }),
            try: async (): Promise<unknown> => (await import(pathToFileURL(path).href)).default,
          }).pipe(Effect.flatMap(validate));
    let settings = yield* validate({});
    let directory = cwd;
    let source: ConfigSource | undefined;
    if (options.config !== undefined) {
      const path = resolve(cwd, options.config);
      const text = yield* read(path);
      if (text === undefined) {
        if (!allowNewConfig) {
          return yield* new ConfigurationError({
            message: `Configuration: Configuration file not found: ${path}`,
          });
        }
      } else {
        const manifest = basename(path) === "package.json";
        source = { manifest, path, text };
        if (manifest) {
          const pkg = yield* parseJson(text);
          const uncutsql = record(pkg) ? pkg.uncutsql : undefined;
          settings = yield* validate(allowNewConfig && uncutsql === undefined ? {} : uncutsql);
        } else {
          settings = yield* load(path, text);
        }
      }
      directory = dirname(path);
    } else {
      // Match the previous project's precedence: package.json before config files.
      const pkgText = yield* read(resolve(cwd, "package.json"));
      const pkg: unknown = pkgText === undefined ? {} : yield* parseJson(pkgText);
      if (record(pkg) && "uncutsql" in pkg) {
        source = { manifest: true, path: resolve(cwd, "package.json"), text: pkgText! };
        settings = yield* validate(pkg.uncutsql);
      } else {
        for (const filename of configNames) {
          const path = resolve(cwd, filename);
          const text = yield* read(path);
          if (text === undefined) {
            continue;
          }
          source = { manifest: false, path, text };
          settings = yield* load(path, text);
          break;
        }
      }
    }
    const { config, generators, mappers } = settings;
    const select = (key: "dialect" | "driver"): PluginSelection | undefined => {
      const acceptance = key === "dialect" ? "experimentalDialect" : "experimentalDriver";
      const name = options[acceptance] ?? config[acceptance];
      const experimental = name === undefined ? {} : { experimental: name };
      const flag = options[key];
      if (flag !== undefined) {
        return { directory: cwd, ...experimental, specifier: flag };
      }
      const specifier = config[key];
      return specifier === undefined ? undefined : { directory, ...experimental, specifier };
    };
    return {
      config,
      configured: source !== undefined,
      decisions:
        options.decisions === undefined
          ? resolve(directory, config.decisions ?? "uncutsql.decisions.json")
          : resolve(cwd, options.decisions),
      decisionsRequired: options.decisions !== undefined || config.decisions !== undefined,
      dialect: select("dialect"),
      directory,
      driver: select("driver"),
      generators: Object.fromEntries(
        Object.entries(generators ?? {}).map(([name, entry]) => [
          name,
          {
            ...entry,
            output: resolve(directory, entry.output),
            plugin: { directory, specifier: entry.plugin },
          },
        ]),
      ),
      mappers: Object.fromEntries(
        Object.entries(mappers ?? {}).map(([name, entry]) => [
          name,
          { ...entry, plugin: { directory, specifier: entry.plugin } },
        ]),
      ),
      migrations:
        options.migrations === undefined
          ? config.migrations && resolve(directory, config.migrations)
          : resolve(cwd, options.migrations),
      schema:
        options.schema === undefined
          ? config.schema && resolve(directory, config.schema)
          : options.schema === "-"
            ? "-"
            : resolve(cwd, options.schema),
      source,
    };
  });

/**
 * The atomic capability marker of this configuration API. `1` means all three hold together:
 * structural resolution works (`resolveStructuralConfig`), the default `resolveConfig` is
 * validated (it loads the selected dialect and runs `checkManagedSchemas` when `managedSchemas`
 * is defined), and `loadDialectModule` has rules-aware managed-schema validation. Editors gate a
 * workspace installation on this marker plus a `resolveStructuralConfig` function before calling
 * any configuration API, so an older module is refused atomically instead of partially used.
 */
export const configValidationCapability = 1;

/**
 * Resolves the configuration, validated by default. When `managedSchemas` is defined, loads the
 * selected dialect plugin and runs `checkManagedSchemas` before returning, so every command and
 * API path that resolves the configuration validates the list before its own early returns.
 * Without a list no plugin runs and resolution stays structural. A defined list with no selected
 * dialect fails with the loader's `PluginError`. The error union therefore includes `PluginError`
 * from plugin execution, and resolving a defined list executes plugin code; the success shape is
 * unchanged. Use `resolveStructuralConfig` for structural-only resolution (init, editor
 * discovery).
 */
export const resolveConfig = (
  options: Parameters<typeof resolveStructuralConfig>[0],
  cwd: string,
  allowNewConfig = false,
) =>
  Effect.gen(function* () {
    const settings = yield* resolveStructuralConfig(options, cwd, allowNewConfig);
    if (settings.config.managedSchemas !== undefined) {
      const dialect = yield* loadDialect(settings.dialect);
      yield* checkManagedSchemas(dialect, settings.config.managedSchemas);
    }
    return settings;
  });
