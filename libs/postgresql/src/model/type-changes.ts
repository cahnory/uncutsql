// `DROP TYPE` and the `ALTER TYPE` renames over the structure that the statements before them give
// (ADR 0036 Decisions 3 and 4.5). Each change checks every precondition first, then applies whole.
import { functionKey, tableKey } from "@uncutsql/core";
import type {
  DatabaseEnum,
  DatabaseFunction,
  DatabaseSchema,
  DatabaseTable,
  TableIdentity,
} from "@uncutsql/core";

import { isUserTypeName } from "../codecs/type-name.ts";
import type { Refusal, Structure } from "./alterations.ts";
import { isEnumDataType } from "./data-type.ts";
import { renameEnums } from "./enum-renames.ts";
import type { EnumRenameMaps } from "./enum-renames.ts";
import { modelUserTypes } from "./enums.ts";
import { maxNameBytes, nameTooLong, relationIdentity } from "./identity.ts";

/** `Structure` with what else can use a type. Externals are those declared so far. */
export interface TypeStructure extends Structure {
  readonly declaredExternalFunctions: DatabaseFunction[];
  readonly declaredExternalTables: DatabaseTable[];
  readonly enums: Map<string, DatabaseEnum>;
  readonly externalEnums: readonly DatabaseEnum[];
  readonly functions: Map<string, DatabaseFunction>;
}

const label = ({ name, schema }: TableIdentity): string => `${schema}.${name}`;

/** Whether `value` names the type `key`, as a type name of a cast or as a model type. */
const usesType = (value: unknown, key: string): boolean => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  if (!Array.isArray(value) && (isUserTypeName(value) || isEnumDataType(value))) {
    const { name, schema } = value as { readonly name: string; readonly schema?: string };
    return tableKey(relationIdentity(schema, name)) === key;
  }
  return Object.values(value).some((item) => usesType(item, key));
};

/** Each object that can use a type, as messages write it, with the part that would name it. */
export function* typeUsers(state: TypeStructure): Generator<readonly [string, unknown]> {
  for (const [key, table] of state.relations) {
    const of = `table ${label(table.identity)}`;
    for (const column of table.columns) {
      yield [`column ${column.name} of ${of}`, column];
    }
    yield [`a constraint of ${of}`, table.constraints];
    for (const index of state.tableIndexes.get(key) ?? []) {
      yield [`index ${table.identity.schema}.${index.name}`, index];
    }
  }
  for (const table of state.declaredExternalTables) {
    yield [`external table ${label(table.identity)}`, table];
  }
  for (const view of state.views.values()) {
    yield [`view ${label(view.identity)}`, view.query];
  }
  for (const trigger of state.triggers.values()) {
    yield [`trigger ${trigger.name} on ${label(trigger.target)}`, trigger.definition];
  }
  for (const fn of state.functions.values()) {
    yield [`function ${label(fn.identity)}`, [fn.signature, fn.definition]];
  }
  for (const fn of state.declaredExternalFunctions) {
    yield [`external function ${label(fn.identity)}`, [fn.signature, fn.definition]];
  }
}

/** `DROP TYPE` of the managed enum `identity`, which nothing may use. */
export const dropType = (state: TypeStructure, identity: TableIdentity): Refusal | undefined => {
  const key = tableKey(identity);
  for (const [user, value] of typeUsers(state)) {
    if (usesType(value, key)) {
      return { code: "DependentObject", reason: `${user} depends on type ${label(identity)}` };
    }
  }
  state.enums.delete(key);
  state.comments.delete(JSON.stringify(["enum", key]));
  return undefined;
};

const moveComment = (state: Structure, kind: string, from: string, to: string) => {
  const slot = JSON.stringify([kind, from]);
  const text = state.comments.get(slot);
  if (text !== undefined && from !== to) {
    state.comments.delete(slot);
    state.comments.set(JSON.stringify([kind, to]), text);
  }
};

const refill = <T>(map: Map<string, T>, entries: readonly (readonly [string, T])[]) => {
  map.clear();
  entries.forEach(([key, item]) => map.set(key, item));
};

/** Applies renames of types or labels to every object of the structure. */
const carry = (state: TypeStructure, renames: EnumRenameMaps) => {
  const relationKeys = [...state.relations.keys()];
  const functionKeys = [...state.functions.keys()];
  // The model form of every type name, which `renameEnums` reads.
  const model = renameEnums(
    modelUserTypes<DatabaseSchema>({
      enums: [...state.enums.values()],
      externals: {
        functions: state.declaredExternalFunctions,
        tables: state.declaredExternalTables,
      },
      functions: [...state.functions.values()],
      tables: [...state.relations].map(([key, table]) => {
        const indexes = state.tableIndexes.get(key);
        return indexes === undefined ? table : { ...table, indexes };
      }),
      triggers: [...state.triggers.values()],
      views: [...state.views.values()],
    }),
    renames,
  );
  model.tables.forEach((item, at) => {
    const key = relationKeys[at]!;
    if (!state.tableIndexes.has(key)) {
      state.relations.set(key, item);
      return;
    }
    const { indexes = [], ...table } = item;
    state.relations.set(key, table);
    state.tableIndexes.set(key, [...indexes]);
    for (const index of indexes) {
      state.indexes.set(tableKey(relationIdentity(item.identity.schema, index.name)), {
        index,
        table: key,
      });
    }
  });
  const views = model.views!;
  refill(
    state.views,
    views.map((view) => [tableKey(view.identity), view]),
  );
  const triggerKeys = [...state.triggers.keys()];
  refill(
    state.triggers,
    model.triggers!.map((trigger, at) => [triggerKeys[at]!, trigger]),
  );
  refill(
    state.functions,
    model.functions!.map((fn, at) => {
      moveComment(state, "function", functionKeys[at]!, functionKey(fn));
      return [functionKey(fn), fn];
    }),
  );
  refill(
    state.enums,
    model.enums!.map((item) => [tableKey(item.identity), item]),
  );
  state.declaredExternalTables.splice(0, Infinity, ...model.externals!.tables!);
  state.declaredExternalFunctions.splice(0, Infinity, ...model.externals!.functions!);
};

/** What already has the type name `identity`: a type, or a relation through its row type. */
const typeNameHolder = (state: TypeStructure, identity: TableIdentity): string | undefined => {
  const key = tableKey(identity);
  if (state.enums.has(key)) {
    return "a type";
  }
  if (state.externalEnums.some((item) => tableKey(item.identity) === key)) {
    return "an external type";
  }
  if (state.relations.has(key)) {
    return "the row type of a table";
  }
  if (state.views.has(key)) {
    return "the row type of a view";
  }
  return state.externalTables.some((table) => tableKey(table.identity) === key)
    ? "the row type of an external table"
    : undefined;
};

const tooLong = (code: string, what: string, name: string): Refusal => ({
  code,
  reason: `${what} ${JSON.stringify(name)} is longer than ${maxNameBytes} bytes`,
});

/** `ALTER TYPE … RENAME TO`, which every user of the type follows. */
export const renameType = (
  state: TypeStructure,
  identity: TableIdentity,
  name: string,
): Refusal | undefined => {
  if (nameTooLong(name)) {
    return tooLong("NameTooLong", "name", name);
  }
  const holder = typeNameHolder(state, { ...identity, name });
  if (holder !== undefined) {
    return { code: "DuplicateType", reason: `the name is taken by ${holder}` };
  }
  const key = tableKey(identity);
  carry(state, { enums: new Map([[key, name]]) });
  moveComment(state, "enum", key, tableKey({ ...identity, name }));
  return undefined;
};

/** `ALTER TYPE … RENAME VALUE`, which every literal of the label follows. */
export const renameValue = (
  state: TypeStructure,
  identity: TableIdentity,
  from: string,
  to: string,
): Refusal | undefined => {
  const key = tableKey(identity);
  const { values } = state.enums.get(key)!;
  if (!values.includes(from)) {
    return {
      code: "UnknownEnumValue",
      reason: `${JSON.stringify(from)} is not a label of the type`,
    };
  }
  if (values.includes(to)) {
    return {
      code: "DuplicateEnumValue",
      reason: `the type already has label ${JSON.stringify(to)}`,
    };
  }
  if (nameTooLong(to)) {
    return tooLong("InvalidEnumValue", "label", to);
  }
  carry(state, { values: new Map([[key, new Map([[from, to]])]]) });
  return undefined;
};
