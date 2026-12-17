// `ALTER EXTENSION … UPDATE TO` and `DROP EXTENSION` (ADR 0036 slice S5-5), and what uses an
// extension: its types, functions, index access methods and operator classes (ADR 0026).
import type { DatabaseExtension, DatabaseIndex, DatabaseTable } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { Expression } from "../codecs/expression/types.ts";
import { dependentIndexes } from "./alter-index.ts";
import { dropDependentTriggers, dropIndexes, dropViews, indexHolder } from "./alterations.ts";
import type { Refusal } from "./alterations.ts";
import type { DataType } from "./data-type.ts";
import { isEnumDataType } from "./data-type.ts";
import { accessMethodExtension, extensionByName } from "./extensions/catalog.ts";
import { writtenName } from "./extensions/declarations.ts";
import type { ExtensionEntry } from "./extensions/entry.ts";
import { acceptsExtensionCall } from "./extensions/functions.ts";
import { writtenClassExtension } from "./extensions/indexes.ts";
import { callableFunctions } from "./functions.ts";
import { defaultNamespace } from "./identity.ts";
import { methodOption, termColumn } from "./indexes.ts";
import { viewExtensions } from "./materialized-views.ts";
import { extensionColumnDefault } from "./operator-classes.ts";
import { typeUsers } from "./type-changes.ts";
import type { TypeStructure } from "./type-changes.ts";
import { isMaterialized } from "./views.ts";

/** `TypeStructure` with the extensions declared so far, which the changes edit in place. */
export interface ExtensionStructure extends TypeStructure {
  readonly extensions: DatabaseExtension[];
  readonly externalExtensions: readonly DatabaseExtension[];
}

type Node = Readonly<Record<string, unknown>>;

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
  isRecord(value) &&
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
  const declared = [
    ...callableFunctions(state.functions.values()),
    ...state.declaredExternalFunctions,
  ].some((fn) => fn.identity.schema === schema && fn.name === call["name"]);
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
  if (!isRecord(value)) {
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
const indexUses = (
  { entry }: Provision,
  columns: DatabaseTable["columns"],
  index: DatabaseIndex,
): boolean => {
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
    const type = columns.find((item) => item.name === column)?.dataType as unknown as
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
    // The default class of a materialized view column follows its type, which the table that the
    // view reads already holds (a view with such a column depends on that table's column).
    const table = state.relations.get(key);
    const holder = table ?? state.views.get(key)!;
    const index = indexes.find((item) => indexUses(provision, table?.columns ?? [], item));
    if (index !== undefined) {
      return `index ${holder.identity.schema}.${index.name}`;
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

/**
 * `DROP EXTENSION`: refused while an object, external ones included, uses it. The plain indexes
 * that depend on it (`ALTER INDEX … DEPENDS ON EXTENSION`) are dropped with it; the index of a key
 * constraint is not, so that the extension is refused without `CASCADE` (checked natively).
 */
export const dropExtension = (state: ExtensionStructure, name: string): Refusal | undefined => {
  const refusal = notManaged(state, name);
  if (refusal !== undefined) {
    return refusal;
  }
  const extension = state.extensions.find((item) => item.name === name)!;
  const { keys, plain } = dependentIndexes(state, name);
  const key = keys[0];
  if (key !== undefined) {
    return {
      code: "DependentObject",
      reason: `index ${key.schema}.${key.name} depends on extension ${writtenName(name)}`,
    };
  }
  // The indexes that depend on the extension go with it: they use it in no other way.
  const dropped = new Set(plain.map((item) => `${item.schema}.${item.name}`));
  const user = userOf(
    {
      ...state,
      tableIndexes: new Map(
        [...state.tableIndexes].map(([table, indexes]) => [
          table,
          indexes.filter(
            (index) => !dropped.has(`${indexHolder(state, table).identity.schema}.${index.name}`),
          ),
        ]),
      ),
    },
    extension,
  );
  if (user !== undefined) {
    return { code: "DependentObject", reason: `${user} depends on extension ${writtenName(name)}` };
  }
  const dropping = dropIndexes(state, plain, false);
  if (dropping !== undefined) {
    return dropping;
  }
  // The triggers that depend on the extension go with it (`DEPENDS ON EXTENSION`, checked natively).
  dropDependentTriggers(state, name);
  // A materialized view that depends on the extension goes with it, if nothing reads the view.
  const dependent = [...state.views.values()].filter(
    (view) => isMaterialized(view) && viewExtensions(view).includes(name),
  );
  if (dependent.length > 0) {
    const viewDrop = dropViews(
      state,
      dependent.map((view) => view.identity),
      true,
      false,
      false,
    );
    if (viewDrop !== undefined) {
      return viewDrop;
    }
  }
  for (let at = state.extensions.length - 1; at >= 0; at -= 1) {
    if (state.extensions[at]!.name === name) {
      state.extensions.splice(at, 1);
    }
  }
  state.comments.delete(JSON.stringify(["extension", name]));
  return undefined;
};
