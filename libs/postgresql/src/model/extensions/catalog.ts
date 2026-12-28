// The closed extension catalog of ADR 0026 Decision 3, as dialect data, with its lookups. A lookup
// searches the whole catalog: the caller checks that the owning extension is declared.
import type { AccessItem, AccessKind } from "../access-lists.ts";
import { contribExtensions } from "./contrib.ts";
import type {
  ExtensionEntry,
  ExtensionFunction,
  ExtensionOperatorClass,
  ExtensionRelation,
  ExtensionType,
} from "./entry.ts";
import { languageExtensions } from "./languages.ts";
import { vectorExtension } from "./vector.ts";

/** The supported extensions, in name order. */
export const extensionCatalog: readonly ExtensionEntry[] = [
  ...contribExtensions,
  ...languageExtensions,
  vectorExtension,
].toSorted((left, right) => (left.name < right.name ? -1 : 1));

/** A catalog object with the extension that provides it. */
export interface Provided<A> {
  readonly extension: ExtensionEntry;
  readonly value: A;
}

const provided = <A>(
  objects: (extension: ExtensionEntry) => readonly A[],
): readonly Provided<A>[] =>
  extensionCatalog.flatMap((extension) =>
    objects(extension).map((value) => ({ extension, value })),
  );

const extensions = new Map(extensionCatalog.map((extension) => [extension.name, extension]));
const types = new Map(
  provided((extension) => extension.types).map((found) => [found.value.name, found]),
);
const relations = new Map(
  provided((extension) => extension.relations).map((found) => [found.value.name, found]),
);
const functions = new Map<string, Provided<ExtensionFunction>[]>();
for (const found of provided((extension) => extension.functions)) {
  const overloads = functions.get(found.value.name);
  if (overloads === undefined) {
    functions.set(found.value.name, [found]);
  } else {
    overloads.push(found);
  }
}
const accessMethods = new Map(
  provided((extension) => extension.accessMethods).map((found) => [found.value, found.extension]),
);
const operatorClasses = provided((extension) => extension.operatorClasses);
const classKey = (method: string, rest: string): string => JSON.stringify([method, rest]);
const classesByName = new Map(
  operatorClasses.map((found) => [classKey(found.value.method, found.value.name), found]),
);
const defaultClasses = new Map(
  operatorClasses
    .filter((found) => found.value.default)
    .map((found) => [classKey(found.value.method, found.value.input), found]),
);

/** Every extension operator class named `name`, one per method that has it. */
export const extensionOperatorClassesNamed = (
  name: string,
): readonly Provided<ExtensionOperatorClass>[] =>
  operatorClasses.filter(({ value }) => value.name === name);

export const extensionByName = (name: string): ExtensionEntry | undefined => extensions.get(name);

export const extensionType = (name: string): Provided<ExtensionType> | undefined => types.get(name);

export const extensionRelation = (name: string): Provided<ExtensionRelation> | undefined =>
  relations.get(name);

/**
 * The initial list of a member of `extension`; `undefined` when it has the default of its kind.
 * `args` are a routine's input argument types.
 */
export const extensionInitialAccess = (
  extension: ExtensionEntry,
  kind: AccessKind,
  name: string,
  args?: readonly string[],
): readonly AccessItem[] | undefined =>
  extension.initialAccess.find(
    (found) =>
      found.kind === kind &&
      found.name === name &&
      JSON.stringify(found.arguments) === JSON.stringify(args),
  )?.items;

/** Every overload of `name`, whatever the extension. */
export const extensionFunctions = (name: string): readonly Provided<ExtensionFunction>[] =>
  functions.get(name) ?? [];

/** The extension that provides the index access method `name`. */
export const accessMethodExtension = (name: string): ExtensionEntry | undefined =>
  accessMethods.get(name);

export const extensionOperatorClass = (
  method: string,
  name: string,
): Provided<ExtensionOperatorClass> | undefined => classesByName.get(classKey(method, name));

/** The default class of `method` for the input type `input`, as `format_type` writes it. */
export const extensionDefaultOperatorClass = (
  method: string,
  input: string,
): Provided<ExtensionOperatorClass> | undefined => defaultClasses.get(classKey(method, input));
