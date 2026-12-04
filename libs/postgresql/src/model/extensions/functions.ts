// The extension functions of ADR 0026 Decision 3: the catalog overloads a call can reach through the
// declared extensions, and why a call reaches none.
import { defaultNamespace } from "../identity.ts";
import { extensionFunctions } from "./catalog.ts";
import { writtenName } from "./declarations.ts";
import type { ExtensionFunction } from "./entry.ts";
import type { ExtensionScope } from "./types.ts";

/** The catalog overloads of `schema.name` from the extensions declared before the statement. */
export const extensionOverloads = (
  schema: string,
  name: string,
  scope: ExtensionScope,
): readonly ExtensionFunction[] =>
  extensionFunctions(name)
    .filter(({ extension }) => {
      const declared = scope.earlier(extension.name);
      return declared !== undefined && (declared.schema ?? defaultNamespace) === schema;
    })
    .map(({ value }) => value);

/** Tells the scope the declared extensions that provide the `accepted` overloads of a call. */
export const useExtensions = (
  schema: string,
  name: string,
  accepted: readonly ExtensionFunction[],
  scope: ExtensionScope,
): void => {
  for (const { extension, value } of extensionFunctions(name)) {
    const declared = scope.earlier(extension.name);
    if (
      declared !== undefined &&
      (declared.schema ?? defaultNamespace) === schema &&
      accepted.includes(value)
    ) {
      scope.used?.(declared);
    }
  }
};

/** Whether a call with `count` arguments (`undefined` for `f(*)`) is accepted by `fn`'s arity. */
export const acceptsExtensionCall = (fn: ExtensionFunction, count: number | undefined): boolean =>
  count !== undefined &&
  fn.arguments.length - (fn.defaults ?? 0) <= count &&
  (fn.variadic === true || count <= fn.arguments.length);

/**
 * What a call to `schema.name` that resolves to nothing says about the extensions providing `name`,
 * or `undefined` when none does or one is already declared in `schema` (the arity is then wrong).
 */
export const extensionFunctionHint = (
  schema: string,
  name: string,
  scope: ExtensionScope,
): string | undefined => {
  const providers = [...new Set(extensionFunctions(name).map(({ extension }) => extension.name))];
  const first = providers[0];
  if (first === undefined) {
    return undefined;
  }
  const subject = `${name} is provided by extension ${providers.join(" or ")}`;
  const earlier = providers.flatMap((provider) => scope.earlier(provider) ?? []);
  if (earlier.some((item) => (item.schema ?? defaultNamespace) === schema)) {
    return undefined;
  }
  const elsewhere = earlier[0];
  if (elsewhere !== undefined) {
    const actual = elsewhere.schema ?? defaultNamespace;
    return `${name} is provided by extension ${elsewhere.name}, which is in schema ${actual}; write ${writtenName(actual)}.${name}(…)`;
  }
  if (providers.some(scope.declared)) {
    return `${subject}, which is declared later; declare an extension before the statements that use its functions`;
  }
  return `${subject}; declare it with CREATE EXTENSION ${writtenName(first)}${
    schema === defaultNamespace ? "" : ` SCHEMA ${writtenName(schema)}`
  }`;
};
