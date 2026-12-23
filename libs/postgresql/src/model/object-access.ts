// The owner and the default access list of the objects of the database (ADR 0074 Decision 5.2,
// planner decisions F5 and F6), and the built-in and extension routines a privilege names. Replay
// reads them for its statements and the writing of a model for the statements it writes.
import type { SchemaValue, TableIdentity } from "@uncutsql/core";

import { modelTypeName } from "../codecs/type-name.ts";
import { defaultAccess, objectDefaultAccess, publicSchemaInitialList } from "./access-lists.ts";
import type { AccessItem, AccessKind } from "./access-lists.ts";
import { builtinFunctions, builtinInitialAccess } from "./builtin-catalog.ts";
import type { BuiltinFunction } from "./builtin-catalog.ts";
import { extensionByName, extensionInitialAccess } from "./extensions/catalog.ts";
import { defaultNamespace, ownerOption } from "./identity.ts";

/** The owner of the `public` schema when none is recorded. */
const publicOwner = "pg_database_owner";

interface Owned {
  readonly definition?: unknown;
  /** A wrapper or server lists its own options here, which name no owner. */
  readonly options?: unknown;
}

/** The owner as access items name it: the model records none for the running role. */
export const objectOwner = (item: Owned | undefined): string => {
  const options = item?.options as { readonly [key: string]: SchemaValue } | undefined;
  const definition = item?.definition as { readonly [key: string]: SchemaValue } | undefined;
  return (options?.[ownerOption] ?? definition?.[ownerOption] ?? "CURRENT_USER") as string;
};

/**
 * The owner of a sequence: PostgreSQL gives an owned sequence its table's owner, whatever
 * statement changes it.
 */
export const sequenceOwner = (
  sequence: Owned & { readonly owner?: { readonly table: TableIdentity } },
  tableOf: (table: TableIdentity) => Owned | undefined,
): string =>
  objectOwner(
    sequence.owner === undefined ? sequence : (tableOf(sequence.owner.table) ?? sequence),
  );

/** The owner and the default list of an object. */
export interface Access {
  readonly fallback: readonly AccessItem[];
  readonly owner: string;
}

/** `initial` is the list a catalog records, when it differs from the default of the kind. */
export const accessOf = (
  kind: AccessKind,
  owner: string,
  initial?: readonly AccessItem[],
): Access => ({
  // Every kind of an object of the database has a default.
  fallback: (objectDefaultAccess(kind, owner, initial) ?? defaultAccess(kind, owner))!,
  owner,
});

/** A column has no privilege until one is granted, its owner included. */
export const columnAccess = (owner: string): Access => ({ fallback: [], owner });

export const namespaceAccess = (name: string, item: Owned | undefined): Access => {
  const recorded = objectOwner(item);
  const isPublic = name === defaultNamespace;
  return accessOf(
    "SCHEMA",
    isPublic && recorded === "CURRENT_USER" ? publicOwner : recorded,
    isPublic ? publicSchemaInitialList : undefined,
  );
};

/** The default list of an object the extension `extension` provides. */
export const providedAccess = (
  extension: string,
  kind: AccessKind,
  name: string,
  argumentTypes?: readonly string[],
): Access => {
  const entry = extensionByName(extension);
  return accessOf(
    kind,
    "CURRENT_USER",
    entry === undefined ? undefined : extensionInitialAccess(entry, kind, name, argumentTypes),
  );
};

/** A type of a routine signature, as `format_type` writes it without its modifier. */
export const signatureLabel = (type: SchemaValue): string => {
  const { dimensions, name } = type as { readonly dimensions?: unknown; readonly name: string };
  return `${name}${dimensions === undefined ? "" : "[]"}`;
};

const catalogLabel = (name: string): string => {
  const direct = modelTypeName(name);
  if (direct !== undefined) {
    return direct;
  }
  const element = name.startsWith("_") ? modelTypeName(name.slice(1)) : undefined;
  return element === undefined ? name : `${element}[]`;
};

/** The built-in routines of the name, those with the input types of `signature` when given. */
export const builtinRoutines = (
  name: string,
  signature?: readonly SchemaValue[],
): readonly BuiltinFunction[] => {
  const wanted = signature === undefined ? undefined : signature.map(signatureLabel).join(",");
  return builtinFunctions().filter(
    (fn) =>
      fn.name === name &&
      (wanted === undefined || fn.argumentTypes.map(catalogLabel).join(",") === wanted),
  );
};

/** The signature of a built-in routine, in the form of the model. */
export const builtinSignature = (
  fn: Pick<BuiltinFunction, "argumentTypes">,
): readonly SchemaValue[] => fn.argumentTypes.map((type) => typeOfLabel(catalogLabel(type)));

/** The signature form of a `format_type` spelling. */
export const typeOfLabel = (label: string): SchemaValue =>
  (label.endsWith("[]")
    ? { dimensions: [{}], name: label.slice(0, -2) }
    : { name: label }) as SchemaValue;

export const builtinRoutineAccess = (fn: BuiltinFunction): Access =>
  accessOf("FUNCTION", "CURRENT_USER", builtinInitialAccess("FUNCTION", fn.name, fn.argumentTypes));
