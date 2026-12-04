// `ALTER EXTENSION … UPDATE TO` and `DROP EXTENSION` (ADR 0036 slice S5-5), and what uses an
// extension: its types, functions, index access methods and operator classes (ADR 0026).
import type { DatabaseExtension, DatabaseIndex, DatabaseTable } from "@uncutsql/core";

import type { Expression } from "../codecs/expression/types.ts";
import type { Refusal } from "./alterations.ts";
import type { DataType } from "./data-type.ts";
import { isEnumDataType } from "./data-type.ts";
import { accessMethodExtension, extensionByName } from "./extensions/catalog.ts";
import { writtenName } from "./extensions/declarations.ts";
import type { ExtensionEntry } from "./extensions/entry.ts";
import { acceptsExtensionCall } from "./extensions/functions.ts";
import { writtenClassExtension } from "./extensions/indexes.ts";
import { defaultNamespace } from "./identity.ts";
import { methodOption, termColumn } from "./indexes.ts";
import { extensionColumnDefault } from "./operator-classes.ts";
import { typeUsers } from "./type-changes.ts";
import type { TypeStructure } from "./type-changes.ts";

/** `TypeStructure` with the extensions declared so far, which the changes edit in place. */
export interface ExtensionStructure extends TypeStructure {
  readonly extensions: DatabaseExtension[];
  readonly externalExtensions: readonly DatabaseExtension[];
}

type Node = Readonly<Record<string, unknown>>;

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Why `name` is not a managed extension. */
const notManaged = (state: ExtensionStructure, name: string): Refusal | undefined => {
  if (state.extensions.some((item) => item.name === name)) {
    return undefined;
  }
  return state.externalExtensions.some((item) => item.name === name)
    ? {
        code: "UndeclaredExtension",
        reason: `extension ${writtenName(name)} is external, which another tool owns; change its DECLARE EXTERNAL EXTENSION`,
      }
    : {
        code: "UndeclaredExtension",
        missing: JSON.stringify(["extension", name]),
        reason: `extension ${writtenName(name)} is not declared by an earlier statement`,
      };
};

/** `ALTER EXTENSION … UPDATE TO`: the version is taken as written. */
export const updateExtension = (
  state: ExtensionStructure,
  name: string,
  version: string,
): Refusal | undefined => {
  const refusal = notManaged(state, name);
  if (refusal !== undefined) {
    return refusal;
  }
  state.extensions.forEach((item, at) => {
    if (item.name === name) {
      state.extensions[at] = { ...item, version };
    }
  });
  return undefined;
};

/** What a declared extension provides in its schema. */
interface Provision {
  readonly entry: ExtensionEntry;
  readonly schema: string;
}

/** Whether `value`, a model type or the type name of a cast, is a type of the extension. */
const isTypeOf = ({ entry, schema }: Provision, value: unknown): boolean =>
  isNode(value) &&
  value["kind"] !== "enum" &&
  value["userDefined"] !== true &&
  (value["schema"] ?? defaultNamespace) === schema &&
  entry.types.some((type) => type.name === value["name"]);

/**
 * Whether the call resolves to a function of the extension. Resolved calls to extension functions
 * carry their schema; unqualified ones are built-in. A declared function of that name wins.
 */
const isCallOf = (state: ExtensionStructure, { entry, schema }: Provision, call: Node): boolean => {
  if (call["schema"] !== schema) {
    return false;
  }
  const declared = [...state.functions.values(), ...state.declaredExternalFunctions].some(
    (fn) => fn.identity.schema === schema && fn.name === call["name"],
  );
  const count = Array.isArray(call["arguments"]) ? call["arguments"].length : undefined;
  return (
    !declared &&
    entry.functions.some((fn) => fn.name === call["name"] && acceptsExtensionCall(fn, count))
  );
};

/** Whether a type or a function call of the extension occurs in `value`. */
const occurs = (state: ExtensionStructure, provision: Provision, value: unknown): boolean => {
  if (Array.isArray(value)) {
    return value.some((item) => occurs(state, provision, item));
  }
  if (!isNode(value)) {
    return false;
  }
  if (value["_tag"] === "FunctionCall" && isCallOf(state, provision, value)) {
    return true;
  }
  return Object.entries(value).some(
    ([key, item]) =>
      ((key === "type" || key === "dataType") && isTypeOf(provision, item)) ||
      occurs(state, provision, item),
  );
};

/** Whether the index relies on an access method or operator class of the extension. */
const indexUses = ({ entry }: Provision, table: DatabaseTable, index: DatabaseIndex): boolean => {
  const method = String(index.options?.[methodOption] ?? "btree");
  if (accessMethodExtension(method)?.name === entry.name) {
    return true;
  }
  return (index.terms as unknown as readonly Node[]).some((term) => {
    const opclass = term["opclass"];
    if (typeof opclass === "string") {
      const schema = term["opclassSchema"];
      return (
        writtenClassExtension(method, {
          name: opclass,
          ...(typeof schema === "string" ? { schema } : {}),
        }) === entry.name
      );
    }
    // A column term without a class may rely on the extension's default class for its type.
    const column = termColumn(term["expression"] as unknown as Expression);
    const type = table.columns.find((item) => item.name === column)?.dataType as unknown as
      | DataType
      | undefined;
    return (
      type !== undefined &&
      !isEnumDataType(type) &&
      extensionColumnDefault(method, type)?.extension.name === entry.name
    );
  });
};

/** The first object that uses the extension, as messages write it. */
const userOf = (state: ExtensionStructure, extension: DatabaseExtension): string | undefined => {
  const requiring = [...state.extensions, ...state.externalExtensions].find((item) =>
    extensionByName(item.name)?.requires.includes(extension.name),
  );
  if (requiring !== undefined) {
    return `extension ${writtenName(requiring.name)}`;
  }
  const entry = extensionByName(extension.name);
  if (entry === undefined) {
    return undefined;
  }
  const provision = { entry, schema: extension.schema ?? defaultNamespace };
  for (const [key, indexes] of state.tableIndexes) {
    const table = state.relations.get(key)!;
    const index = indexes.find((item) => indexUses(provision, table, item));
    if (index !== undefined) {
      return `index ${table.identity.schema}.${index.name}`;
    }
  }
  for (const [user, value] of typeUsers(state)) {
    if (occurs(state, provision, value)) {
      return user;
    }
  }
  for (const [what, functions] of [
    ["function", [...state.functions.values()]],
    ["external function", state.declaredExternalFunctions],
  ] as const) {
    const fn = functions.find((item) => item.signature.some((type) => isTypeOf(provision, type)));
    if (fn !== undefined) {
      return `${what} ${fn.identity.schema}.${fn.name}`;
    }
  }
  return undefined;
};

/** `DROP EXTENSION`: refused while an object, external ones included, uses it. */
export const dropExtension = (state: ExtensionStructure, name: string): Refusal | undefined => {
  const refusal = notManaged(state, name);
  if (refusal !== undefined) {
    return refusal;
  }
  const extension = state.extensions.find((item) => item.name === name)!;
  const user = userOf(state, extension);
  if (user !== undefined) {
    return { code: "DependentObject", reason: `${user} depends on extension ${writtenName(name)}` };
  }
  for (let at = state.extensions.length - 1; at >= 0; at -= 1) {
    if (state.extensions[at]!.name === name) {
      state.extensions.splice(at, 1);
    }
  }
  state.comments.delete(JSON.stringify(["extension", name]));
  return undefined;
};
