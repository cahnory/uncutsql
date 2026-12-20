import { Data, Effect } from "effect";

/** A configuration error: structural validation, or the post-load managed-schema validation. */
export class ConfigurationError extends Data.TaggedError("ConfigurationError")<{
  readonly message: string;
}> {}

export interface PluginSelection {
  readonly directory: string;
  /** The experimental plugin name the project accepts (ADR 0040). */
  readonly experimental?: string | undefined;
  readonly specifier: string;
}

/** The error factory of the configuration validators: prefixes the message with `Configuration: `. */
export const invalid = (message: string) =>
  Effect.fail(new ConfigurationError({ message: `Configuration: ${message}` }));

/**
 * The structural validation of `managedSchemas` only: a list of nonempty, unique names. The
 * dialect-required shape runs after the dialect loads, in `checkManagedSchemas` (plugins.ts):
 * the list must be nonempty only when the dialect predefines names (`predefined.length > 0`; a
 * dialect with no predefined names allows `[]`) and must include every predefined name. Command
 * and API paths get that post-load validation from the default `resolveConfig` (config.ts), which
 * loads the selected dialect when the list is defined; init and editor discovery resolve
 * structurally on purpose (see prompts/init.ts and the editor's projectConfig.ts).
 */
export const validateManagedSchemas = (value: unknown) => {
  if (
    !Array.isArray(value) ||
    !value.every((name) => typeof name === "string" && name.length > 0)
  ) {
    return invalid("managedSchemas must be a nonempty list of nonempty schema names");
  }
  const duplicate = value.find((name, index) => value.indexOf(name) !== index);
  if (duplicate !== undefined) {
    return invalid(`managedSchemas lists ${JSON.stringify(duplicate)} more than once`);
  }
  return Effect.void;
};
