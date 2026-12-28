// `SET SCHEMA` of the catalog kinds that live in a schema (ADR 0073 Decision 2.7): the helpers of
// each kind's own `ALTER … SET SCHEMA`, so that `ALTER EXTENSION … SET SCHEMA` moves members as the
// statements do.
import { operatorFamilyKey, operatorKey, tableKey, textSearchKey } from "@uncutsql/core";
import type {
  DatabaseOperator,
  DatabaseOperatorClass,
  DatabaseTextSearchObject,
  TableIdentity,
} from "@uncutsql/core";

import { followOperatorUses, followTextSearchUses } from "./alter-function.ts";
import type { Refusal } from "./alterations.ts";
import { movedConversion } from "./conversions.ts";
import type { ExtensionStructure, Slot } from "./extension-structure.ts";
import { defaultNamespace } from "./identity.ts";
import { renameClassUses } from "./operator-class-uses.ts";
import { followOperator } from "./operator-family-members.ts";
import { movedOperator, moveOperator } from "./operators.ts";
import {
  configurationsOf,
  dictionariesOf,
  movedTextSearch,
  withDictionary,
  withParser,
  withTemplate,
} from "./text-search.ts";
import type { TypeStructure } from "./type-changes.ts";

/**
 * Moves the text search object `item` to `moved`, as `ALTER TEXT SEARCH … SET SCHEMA` does: the
 * constants that name it follow, and so do the dictionaries of a template, the configurations of a
 * parser and the mappings of a dictionary.
 */
export const moveTextSearchObject = (
  state: TypeStructure,
  item: DatabaseTextSearchObject,
  moved: TableIdentity,
): Refusal | undefined => {
  const { identity, kind } = item;
  const textSearch = state.textSearch!;
  // The expressions that name it keep naming it (PostgreSQL holds them by OID).
  const followers = followTextSearchUses(state, item, moved);
  if (followers.conflicts.length > 0) {
    return {
      code: "NotModelledYet",
      reason: `${[...new Set(followers.conflicts)].join(", ")} may name text search ${kind} ${identity.schema === defaultNamespace ? identity.name : `${identity.schema}.${identity.name}`} in a constant that the model does not tell from another use: the constants cannot follow`,
    };
  }
  followers.commit();
  textSearch.delete(textSearchKey(item));
  textSearch.set(textSearchKey({ identity: moved, kind }), movedTextSearch(item, moved));
  // What names the object follows it.
  const to = { name: moved.name, schema: moved.schema! };
  const from = { name: identity.name, schema: identity.schema! };
  if (kind === "template") {
    for (const dictionary of dictionariesOf(textSearch.values(), identity)) {
      textSearch.set(textSearchKey(dictionary), withTemplate(dictionary, to));
    }
  } else if (kind === "parser" || kind === "dictionary") {
    for (const configuration of configurationsOf(textSearch.values(), { identity, kind })) {
      textSearch.set(
        textSearchKey(configuration),
        kind === "parser" ? withParser(configuration, to) : withDictionary(configuration, from, to),
      );
    }
  }
  return undefined;
};

/** Moves the member `key` of a slot to `next`, as the `SET SCHEMA` of its kind does. */
export const moveCatalogMember = (
  state: ExtensionStructure,
  slot: Slot,
  key: string,
  next: TableIdentity,
): Refusal | undefined => {
  const duplicate = (code: string, reason: string): Refusal => ({ code, reason });
  switch (slot) {
    case "conversions": {
      const conversions = state.conversions!;
      if (conversions.has(tableKey(next))) {
        return duplicate(
          "DuplicateConversion",
          `conversion ${JSON.stringify(next.name)} already exists in schema ${JSON.stringify(next.schema)}`,
        );
      }
      const conversion = conversions.get(key)!;
      conversions.delete(key);
      conversions.set(tableKey(next), movedConversion(conversion, next));
      return undefined;
    }
    case "operators": {
      const operators = state.operators!;
      const found = operators.get(key) as DatabaseOperator;
      if (operators.has(operatorKey(movedOperator(found, next.schema!)))) {
        return duplicate(
          "DuplicateOperator",
          `operator ${found.identity.name} already exists in schema ${JSON.stringify(next.schema)}`,
        );
      }
      const followers = followOperatorUses(state, found, next.schema!);
      if (followers.conflicts.length > 0) {
        return {
          code: "NotModelledYet",
          reason: `${[...new Set(followers.conflicts)].join(", ")} use an operator named ${found.identity.name} that may be another one, which the model does not tell: the uses cannot follow the move`,
        };
      }
      followers.commit();
      followOperator(state.operatorFamilies!, found, next.schema!);
      moveOperator(operators, key, next.schema!);
      return undefined;
    }
    case "operatorFamilies": {
      const families = state.operatorFamilies!;
      const family = families.get(key)!;
      const moved = { ...family, identity: next };
      const target = operatorFamilyKey(moved);
      if (families.has(target)) {
        return duplicate(
          "DuplicateOperatorFamily",
          `operator family "${next.name}" for access method "${family.method}" already exists in schema "${next.schema}"`,
        );
      }
      families.delete(key);
      families.set(target, moved);
      return undefined;
    }
    case "operatorClasses": {
      const [familyKey, classKey] = key.split("\u0001") as [string, string];
      const families = state.operatorFamilies!;
      const family = families.get(familyKey)!;
      const item = (family.classes ?? []).find(
        (value) => tableKey(value.identity) === classKey,
      ) as DatabaseOperatorClass;
      const taken = [...families.values()].some(
        (other) =>
          other.method === family.method &&
          (other.classes ?? []).some((value) => tableKey(value.identity) === tableKey(next)),
      );
      if (taken) {
        return duplicate(
          "DuplicateOperatorClass",
          `operator class "${next.name}" for access method "${family.method}" already exists in schema "${next.schema}"`,
        );
      }
      families.set(familyKey, {
        ...family,
        classes: (family.classes ?? []).map((value) =>
          value === item ? { ...value, identity: next } : value,
        ),
      });
      renameClassUses(
        state,
        { method: family.method, name: item.identity.name, schema: item.identity.schema! },
        { method: family.method, name: next.name, schema: next.schema! },
      );
      return undefined;
    }
    default:
      return moveTextSearchObject(state, state.textSearch!.get(key)!, next);
  }
};
