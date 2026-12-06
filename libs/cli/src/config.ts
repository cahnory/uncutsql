import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { Data, Effect } from "effect";

import { compareCodePoints } from "@uncutsql/core/utils";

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
   * Catalog names of the schemas UncutSQL manages, case-sensitive; must include `public`. Without
   * it: `public` and the schemas the schema files create. PostgreSQL only.
   */
  readonly managedSchemas?: readonly string[];
  readonly mappers?: Readonly<Record<string, MapperConfig>>;
  /** Directory containing numbered migrations and the lock, relative to this config. */
  readonly migrations?: string;
  /** Schema file or directory of *.uncut.sql files, relative to this config. */
  readonly schema?: string;
}
export const defineConfig = <T extends UncutConfig>(config: T): T => config;
export class ConfigurationError extends Data.TaggedError("ConfigurationError")<{
  readonly message: string;
}> {}
export class UsageError extends Data.TaggedError("UsageError")<{
  readonly message: string;
  readonly usage?: string | undefined;
}> {}
const record = (value: unknown): value is Record<string, unknown> =>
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

const validateCodegenEntries = <K extends keyof typeof codegenFields>(
  key: K,
  value: unknown,
): NonNullable<UncutConfig[K]> => {
  if (!configRecord(value)) {
    throw new Error(`${key} must be an object`);
  }
  const fields: readonly string[] = codegenFields[key];
  for (const [name, entry] of Object.entries(value)) {
    const location = `${key}[${JSON.stringify(name)}]`;
    if (!nonemptyString(name)) {
      throw new Error(`${location} must have a nonempty name`);
    }
    if (!configRecord(entry)) {
      throw new Error(`${location} must be an object`);
    }
    for (const field of Object.keys(entry)) {
      if (field !== "options" && !fields.includes(field)) {
        throw new Error(`Unknown configuration option: ${location}.${field}`);
      }
    }
    for (const field of fields) {
      if (
        !Object.prototype.propertyIsEnumerable.call(entry, field) ||
        !nonemptyString(entry[field])
      ) {
        throw new Error(`${location}.${field} must be a nonempty string`);
      }
    }
  }
  return value as NonNullable<UncutConfig[K]>;
};

const validateManagedSchemas = (value: unknown) => {
  if (
    !Array.isArray(value) ||
    !value.length ||
    !value.every((name) => typeof name === "string" && name.length > 0)
  ) {
    throw new Error("managedSchemas must be a nonempty list of nonempty schema names");
  }
  const duplicate = value.find((name, index) => value.indexOf(name) !== index);
  if (duplicate !== undefined) {
    throw new Error(`managedSchemas lists ${JSON.stringify(duplicate)} more than once`);
  }
  if (!value.includes("public")) {
    throw new Error(
      'managedSchemas must include "public": an unmanaged public schema is not supported yet',
    );
  }
};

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
const validate = (value: unknown) => {
  if (!record(value)) {
    throw new Error("Expected a configuration object");
  }
  let mappers: UncutConfig["mappers"];
  let generators: UncutConfig["generators"];
  for (const [key, field] of Object.entries(value)) {
    if (key === "mappers") {
      mappers = validateCodegenEntries(key, field);
      continue;
    }
    if (key === "generators") {
      generators = validateCodegenEntries(key, field);
      continue;
    }
    if (key === "managedSchemas") {
      validateManagedSchemas(field);
      continue;
    }
    if (!stringFields.includes(key)) {
      throw new Error(`Unknown configuration option: ${key}`);
    }
    if (!nonemptyString(field)) {
      throw new Error(`${key} must be a nonempty string`);
    }
  }
  for (const [name, { mapper }] of Object.entries(generators ?? {})) {
    if (mappers === undefined || !Object.prototype.propertyIsEnumerable.call(mappers, mapper)) {
      throw new Error(
        `generators[${JSON.stringify(name)}].mapper references unknown profile ${JSON.stringify(mapper)}`,
      );
    }
  }
  return { config: value as UncutConfig, generators, mappers };
};

export type DecisionWriterFlag = "--write-decisions" | "--rewrite-decisions" | "--merge-decisions";

export interface PluginSelection {
  readonly directory: string;
  /** The experimental plugin name the project accepts (ADR 0040). */
  readonly experimental?: string | undefined;
  readonly specifier: string;
}
export interface ConfigSource {
  manifest: boolean;
  path: string;
  text: string;
}

const configNames = [
  ".uncutsqlrc.json",
  "uncutsql.config.json",
  "uncutsql.config.js",
  "uncutsql.config.cjs",
  "uncutsql.config.mjs",
  "uncutsql.config.ts",
  "uncutsql.config.cts",
  "uncutsql.config.mts",
];

export async function discoverInitConfigs(cwd: string) {
  const entries = await readdir(cwd, { withFileTypes: true });
  const files = new Set(
    entries.filter((entry) => entry.isFile() || entry.isSymbolicLink()).map((entry) => entry.name),
  );
  const found = configNames.filter((name) => files.has(name));
  for (const name of [...files].sort(compareCodePoints)) {
    if (!name.endsWith(".json") || configNames.includes(name)) {
      continue;
    }
    try {
      const value: unknown = JSON.parse(await readFile(resolve(cwd, name), "utf8"));
      if (name === "package.json") {
        if (record(value) && "uncutsql" in value) {
          found.unshift(name);
        }
      } else if (
        record(value) &&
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
        ].some((key) => key in value)
      ) {
        validate(value);
        found.push(name);
      }
    } catch {
      // Unrelated JSON files need not be readable project configurations.
    }
  }
  return found;
}

export const resolveConfig = (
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
  Effect.tryPromise({
    catch: (cause) =>
      new ConfigurationError({
        message: `Configuration: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
    try: async () => {
      const read = async (path: string) => {
        try {
          return await readFile(path, "utf8");
        } catch (error) {
          if (record(error) && error.code === "ENOENT") {
            return undefined;
          }
          throw error;
        }
      };
      const load = async (path: string, text: string) =>
        path.endsWith(".json")
          ? validate(JSON.parse(text))
          : validate((await import(pathToFileURL(path).href)).default);
      let settings = validate({});
      let directory = cwd;
      let source: ConfigSource | undefined;
      if (options.config !== undefined) {
        const path = resolve(cwd, options.config);
        const text = await read(path);
        if (text === undefined) {
          if (!allowNewConfig) {
            throw new Error(`Configuration file not found: ${path}`);
          }
        } else {
          const manifest = basename(path) === "package.json";
          source = { manifest, path, text };
          if (manifest) {
            const pkg = JSON.parse(text);
            settings = validate(allowNewConfig && pkg.uncutsql === undefined ? {} : pkg.uncutsql);
          } else {
            settings = await load(path, text);
          }
        }
        directory = dirname(path);
      } else {
        // Match the previous project's precedence: package.json before config files.
        const pkgText = await read(resolve(cwd, "package.json"));
        const pkg: unknown = pkgText === undefined ? {} : JSON.parse(pkgText);
        if (record(pkg) && "uncutsql" in pkg) {
          source = { manifest: true, path: resolve(cwd, "package.json"), text: pkgText! };
          settings = validate(pkg.uncutsql);
        } else {
          for (const filename of configNames) {
            const path = resolve(cwd, filename);
            const text = await read(path);
            if (text === undefined) {
              continue;
            }
            source = { manifest: false, path, text };
            settings = await load(path, text);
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
    },
  });
