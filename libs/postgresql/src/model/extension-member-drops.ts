// What `DROP EXTENSION` does with the members of the catalog kinds (ADR 0073 Decision 2.7, ADR 0061
// Decision 13.7): each kind goes through the helper of its own `DROP … CASCADE`, in an order in
// which members that use one another go together. A non-member that depends on a member refuses
// (`DependentObject`) or, with `CASCADE`, goes with it.
import { tableKey, textSearchKey } from "@uncutsql/core";
import type {
  DatabaseForeignData,
  DatabaseLanguage,
  DatabaseOperator,
  DatabaseTextSearchObject,
  DatabaseTransform,
} from "@uncutsql/core";

import { dropAccessMethodDependents } from "./access-methods.ts";
import {
  describedOperator,
  dropFunctions,
  dropOperators,
  dropTables,
  dropTextSearchUses,
  removeServer,
  removeTextSearch,
  removeWrapper,
  serverTableKeys,
} from "./alterations.ts";
import type { Refusal } from "./alterations.ts";
import { memberOf } from "./extension-structure.ts";
import type { ExtensionStructure, Slot } from "./extension-structure.ts";
import { serverMappings, wrapperServers } from "./foreign-data.ts";
import { isForeignTable } from "./foreign-tables.ts";
import { defaultNamespace } from "./identity.ts";
import { classRefs, dropClassUses } from "./operator-class-uses.ts";
import { transformText, transformUsers } from "./routine-transforms.ts";
import { textSearchUsers } from "./text-search.ts";

/** What the drop of the members of one extension reads. */
export interface MemberDrop {
  readonly cascade: boolean;
  readonly extension: string;
  /** The keys of the members of a slot that are still in the state. */
  /** Deletes the comment and the labels of an object that went. */
  readonly forget: (slot: Slot, key: string) => void;
  readonly members: (slot: Slot) => readonly string[];
}

const dependent = (reason: string): Refusal => ({ code: "DependentObject", reason });

const shown = ({ name, schema }: { readonly name: string; readonly schema?: string }): string =>
  schema === defaultNamespace ? name : `${schema}.${name}`;

/** The functions of `keys`, as `dropFunctions` takes them. */
const functionsOf = (state: ExtensionStructure, keep: (key: string) => boolean) =>
  new Map(
    [...state.functions]
      .filter(([key]) => keep(key))
      .map(([key, fn]) => [key, `${fn.identity.schema}.${fn.identity.name}`] as const),
  );

/** Casts, conversions and transforms: nothing else in the model needs them, but the functions they run. */
export const dropConversionsCastsTransforms = (
  state: ExtensionStructure,
  drop: MemberDrop,
): Refusal | undefined => {
  for (const key of drop.members("casts")) {
    state.casts!.delete(key);
    drop.forget("casts", key);
  }
  for (const key of drop.members("transforms")) {
    const transform = state.transforms!.get(key)!;
    const users = new Set(
      transformUsers(state.functions.values(), transform).filter(
        (fn) => memberOf(fn) !== drop.extension,
      ),
    );
    if (users.size > 0) {
      if (!drop.cascade) {
        return dependent(
          `cannot drop ${transformText(transform)} because other objects depend on it`,
        );
      }
      const refusal = dropFunctions(
        state,
        functionsOf(state, (name) => users.has(state.functions.get(name)!)),
        true,
      );
      if (refusal !== undefined) {
        return refusal;
      }
    }
    state.transforms!.delete(key);
    drop.forget("transforms", key);
  }
  for (const key of drop.members("conversions")) {
    state.conversions!.delete(key);
    drop.forget("conversions", key);
  }
  return undefined;
};

/** Foreign tables, then servers, then wrappers. */
export const dropForeign = (state: ExtensionStructure, drop: MemberDrop): Refusal | undefined => {
  const tables = drop
    .members("relations")
    .filter((key) => isForeignTable(state.relations.get(key)));
  if (tables.length > 0) {
    const refusal = dropTables(state, tables, drop.cascade);
    if (refusal !== undefined) {
      return refusal;
    }
  }
  const foreign = drop
    .members("foreignData")
    .map((key) => [key, state.foreignData!.get(key)!] as const);
  const named = (kind: "foreignDataWrapper" | "server") =>
    foreign.flatMap(([, item]) =>
      item.kind === kind ? [(item as Extract<DatabaseForeignData, { name: string }>).name] : [],
    );
  for (const name of named("server")) {
    const [table] = serverTableKeys(state, name);
    if (table !== undefined && !drop.cascade) {
      return dependent(
        `cannot drop server ${name} because other objects depend on it (foreign table ${state.relations.get(table)!.name} depends on server ${name})`,
      );
    }
    const [mapping] = serverMappings(state.foreignData!.values(), name);
    if (mapping !== undefined && !drop.cascade) {
      return dependent(
        `cannot drop server ${name} because other objects depend on it (user mapping for ${mapping.role} on server ${name} depends on server ${name})`,
      );
    }
  }
  const servers = named("server");
  for (const name of servers) {
    const refusal = removeServer(state, name);
    if (refusal !== undefined) {
      return refusal;
    }
  }
  for (const name of named("foreignDataWrapper")) {
    const [server] = wrapperServers(state.foreignData!.values(), name);
    if (server !== undefined && !drop.cascade) {
      return dependent(
        `cannot drop foreign-data wrapper ${name} because other objects depend on it (server ${server.name} depends on foreign-data wrapper ${name})`,
      );
    }
    removeWrapper(state, name);
  }
  foreign.forEach(([key]) => drop.forget("foreignData", key));
  return undefined;
};

/** Text search objects, operator classes and families, operators and access methods. */
export const dropSearchAndOperators = (
  state: ExtensionStructure,
  drop: MemberDrop,
): Refusal | undefined => {
  const objects = drop
    .members("textSearch")
    .map((key) => [key, state.textSearch!.get(key)!] as const);
  if (objects.length > 0) {
    const gone = new Set(objects.map(([key]) => key));
    const found = new Map<string, DatabaseTextSearchObject>(objects);
    for (const [, item] of objects) {
      const users = textSearchUsers(state.textSearch!.values(), item).filter(
        (user) => !gone.has(textSearchKey(user)),
      );
      if (users.length > 0) {
        if (!drop.cascade) {
          return dependent(
            `cannot drop text search ${item.kind} ${shown(item.identity)} because other objects depend on it (text search ${users[0]!.kind} ${shown(users[0]!.identity)} depends on text search ${item.kind} ${shown(item.identity)})`,
          );
        }
        users.forEach((user) => found.set(textSearchKey(user), user));
      }
    }
    const refusal = dropTextSearchUses(
      state,
      new Map(
        [...found].map(([key, item]) => [key, `text search ${item.kind} ${shown(item.identity)}`]),
      ),
      drop.cascade,
    );
    if (refusal !== undefined) {
      return refusal;
    }
    for (const key of found.keys()) {
      removeTextSearch(state, key);
    }
    objects.forEach(([key]) => drop.forget("textSearch", key));
  }
  const families = state.operatorFamilies!;
  const classKeys = drop.members("operatorClasses");
  const familyKeys = drop.members("operatorFamilies");
  if (classKeys.length + familyKeys.length > 0) {
    const targets = [
      ...classKeys.flatMap((key) => {
        const [familyKey, classKey] = key.split("\u0001") as [string, string];
        const family = families.get(familyKey)!;
        const item = (family.classes ?? []).find((value) => tableKey(value.identity) === classKey)!;
        return [
          {
            describe: `operator class ${shown(item.identity)} for access method ${family.method}`,
            refs: classRefs([{ ...family, classes: [item] }]),
          },
        ];
      }),
      ...familyKeys.map((key) => {
        const family = families.get(key)!;
        return {
          describe: `operator family ${shown(family.identity)} for access method ${family.method}`,
          refs: classRefs([family]),
        };
      }),
    ];
    for (const { describe, refs } of targets) {
      const refusal = dropClassUses(state, refs, describe, drop.cascade);
      if (refusal !== undefined) {
        return refusal;
      }
    }
    for (const key of classKeys) {
      const [familyKey, classKey] = key.split("\u0001") as [string, string];
      const family = families.get(familyKey);
      if (family !== undefined) {
        families.set(familyKey, {
          ...family,
          classes: (family.classes ?? []).filter((item) => tableKey(item.identity) !== classKey),
        });
      }
      drop.forget("operatorClasses", key);
    }
    for (const key of familyKeys) {
      families.delete(key);
      drop.forget("operatorFamilies", key);
    }
  }
  const operators = drop
    .members("operators")
    .map((key) => [key, state.operators!.get(key)!] as const);
  if (operators.length > 0) {
    const refusal = dropOperators(
      state,
      new Map(operators.map(([key, item]) => [key, describedOperator(item as DatabaseOperator)])),
      drop.cascade,
    );
    if (refusal !== undefined) {
      return refusal;
    }
    operators.forEach(([key]) => drop.forget("operators", key));
  }
  for (const key of drop.members("accessMethods")) {
    const refusal = dropAccessMethodDependents(state, state.accessMethods!.get(key)!, drop.cascade);
    if (refusal !== undefined) {
      return refusal;
    }
    state.accessMethods!.delete(key);
    drop.forget("accessMethods", key);
  }
  return undefined;
};

/** Languages, after the functions that are written in them. */
export const dropLanguages = (state: ExtensionStructure, drop: MemberDrop): Refusal | undefined => {
  for (const key of drop.members("languages")) {
    const language = state.languages!.get(key) as DatabaseLanguage;
    const users = functionsOf(
      state,
      (name) => state.functions.get(name)!.definition["language"] === language.name,
    );
    const outside = [...users.keys()].find(
      (name) => memberOf(state.functions.get(name)!) !== drop.extension,
    );
    if (outside !== undefined && !drop.cascade) {
      const fn = state.functions.get(outside)!;
      return dependent(
        `cannot drop language ${language.name} because other objects depend on it (function ${shown(fn.identity)} depends on language ${language.name})`,
      );
    }
    const transforms = [...state.transforms!].filter(
      ([, item]) => (item as DatabaseTransform).language === language.name,
    );
    if (transforms.length > 0 && !drop.cascade) {
      return dependent(
        `cannot drop language ${language.name} because other objects depend on it (${transformText(transforms[0]![1])} depends on language ${language.name})`,
      );
    }
    if (users.size > 0) {
      const refusal = dropFunctions(state, users, true);
      if (refusal !== undefined) {
        return refusal;
      }
    }
    transforms.forEach(([name]) => state.transforms!.delete(name));
    state.languages!.delete(key);
    drop.forget("languages", key);
  }
  return undefined;
};
