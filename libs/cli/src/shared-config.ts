import { Data, Effect } from "effect";

/** A configuration error: structural validation, or the dialect's `managedSchemas` rules. */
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
 * The structural validation of `managedSchemas`: a list of nonempty, unique names. The dialect's
 * rules are checked where the dialect is loaded (`checkManagedSchemas` in plugins.ts).
 */
export const validateManagedSchemas = (value: unknown) => {
  if (
    !Array.isArray(value) ||
    !value.every((name) => typeof name === "string" && name.length > 0)
  ) {
    return invalid("managedSchemas must be a list of nonempty schema names");
  }
  const duplicate = value.find((name, index) => value.indexOf(name) !== index);
  if (duplicate !== undefined) {
    return invalid(`managedSchemas lists ${JSON.stringify(duplicate)} more than once`);
  }
  return Effect.void;
};
