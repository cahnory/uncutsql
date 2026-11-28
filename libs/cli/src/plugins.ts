import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { Data, Effect } from "effect";
import { resolve as resolveModule } from "import-meta-resolve";

import { decodeGeneratorPlugin, decodeMapperPlugin } from "@uncutsql/core";
import type { Dialect, MigrationExecutor } from "@uncutsql/core";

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

const load = (selection: PluginSelection | undefined, kind: keyof typeof exportNames) =>
  Effect.tryPromise({
    catch: (cause) =>
      new PluginError({
        message: `Cannot load ${kind}${selection ? ` ${JSON.stringify(selection.specifier)}` : ""}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
    try: async () => {
      if (selection === undefined) {
        throw new Error(`Select a ${kind} with --${kind} or configuration`);
      }
      const { directory, specifier } = selection;
      const url = specifier.startsWith("file:")
        ? specifier
        : isAbsolute(specifier) || specifier.startsWith(".")
          ? pathToFileURL(resolve(directory, specifier)).href
          : resolveModule(specifier, pathToFileURL(resolve(directory, "package.json")).href);
      const module: unknown = await import(url);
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
      return exported;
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
