// What the changes of an extension edit, and the check every one of them starts with. A module of
// its own so that the members of an extension (`extension-members.ts`) and the changes that use
// them (`extension-changes.ts`) do not import each other.
import { tableKey } from "@uncutsql/core";
import type {
  DatabaseAccessMethod,
  DatabaseCollation,
  DatabaseExtension,
  DatabaseLanguage,
  DatabaseNamespace,
  DatabaseOperatorClass,
  DatabaseOperatorFamily,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { Refusal } from "./alterations.ts";
import { writtenName } from "./extensions/declarations.ts";
import { memberOfKey } from "./identity.ts";
import type { TypeStructure } from "./type-changes.ts";

/** `TypeStructure` with the extensions declared so far, which the changes edit in place. */
export interface ExtensionStructure extends TypeStructure {
  /** The access methods, where the statement reads them: a member may be one (ADR 0073 Decision 2.7). */
  readonly accessMethods?: Map<string, DatabaseAccessMethod>;
  /** The collations, where the statement reads them: a member may be one (ADR 0061 Decision 13.3). */
  readonly collations?: Map<string, DatabaseCollation>;
  readonly extensions: DatabaseExtension[];
  readonly externalExtensions: readonly DatabaseExtension[];
  /** The languages, where the statement reads them: a member may be one. */
  readonly languages?: Map<string, DatabaseLanguage>;
  /** The schemas, where the statement reads them: a member may be one. */
  readonly namespaces?: Map<string, DatabaseNamespace>;
}

/** The lists of a state that hold objects an extension can own. */
export type Slot =
  | "accessMethods"
  | "casts"
  | "collations"
  | "conversions"
  | "domains"
  | "enums"
  | "eventTriggers"
  | "foreignData"
  | "functions"
  | "languages"
  | "namespaces"
  | "operatorClasses"
  | "operatorFamilies"
  | "operators"
  | "relations"
  | "sequences"
  | "textSearch"
  | "transforms"
  | "types"
  | "views";

/** An object of a slot, as far as membership reads it. */
export interface Item {
  readonly identity?: TableIdentity;
  readonly name?: string;
}

/** The key of an operator class in the slot `operatorClasses`: its family's key, then its own. */
export const classSlotKey = (familyKey: string, identity: TableIdentity): string =>
  `${familyKey}\u0001${tableKey(identity)}`;

/**
 * The objects of a slot by key. The classes of `operatorClasses` are read out of their families,
 * each with the `method` of its family; `setItem` writes them back.
 */
export const mapOf = (state: ExtensionStructure, slot: Slot): Map<string, Item> | undefined => {
  if (slot === "operatorClasses") {
    return new Map(
      [...(state.operatorFamilies ?? [])].flatMap(([familyKey, family]) =>
        (family.classes ?? []).map((item): readonly [string, Item] => [
          classSlotKey(familyKey, item.identity),
          { ...item, method: family.method } as Item,
        ]),
      ),
    );
  }
  return (state as unknown as Partial<Record<Slot, Map<string, Item>>>)[slot];
};

/** Replaces the object `key` of a slot. */
export const setItem = (state: ExtensionStructure, slot: Slot, key: string, item: Item): void => {
  if (slot !== "operatorClasses") {
    mapOf(state, slot)!.set(key, item);
    return;
  }
  const [familyKey, classKey] = key.split("\u0001") as [string, string];
  const families = state.operatorFamilies!;
  const family = families.get(familyKey)!;
  const { method: _method, ...next } = item as DatabaseOperatorClass & { readonly method: string };
  families.set(familyKey, {
    ...family,
    classes: (family.classes ?? []).map((value) =>
      tableKey(value.identity) === classKey ? next : value,
    ),
  } satisfies DatabaseOperatorFamily);
};

export const bagName = (item: object): "definition" | "options" =>
  "definition" in item ? "definition" : "options";

/** The extension an object is a member of, if any. */
export const memberOf = (item: object): string | undefined => {
  const bag = (item as Record<string, unknown>)[bagName(item)];
  const value = isRecord(bag) ? bag[memberOfKey] : undefined;
  return typeof value === "string" ? value : undefined;
};

/** The name of an object of a slot: what a `DROP` statement writes, `""` for casts and transforms. */
export const itemName = (slot: Slot, item: Item): string =>
  slot === "casts" || slot === "transforms" ? "" : (item.name ?? item.identity?.name ?? "");

/** Why `name` is not a managed extension. */
export const notManaged = (state: ExtensionStructure, name: string): Refusal | undefined => {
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
