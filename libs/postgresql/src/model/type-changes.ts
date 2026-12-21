// `DROP TYPE` and the `ALTER TYPE` renames over the structure that the statements before them give
// (ADR 0036 Decisions 3 and 4.5). Each change checks every precondition first, then applies whole.
import {
  functionKey,
  operatorFamilyKey,
  policyKey,
  ruleKey,
  statisticsKey,
  tableKey,
} from "@uncutsql/core";
import type {
  DatabaseDomain,
  DatabaseEnum,
  DatabaseFunction,
  DatabaseOperatorClass,
  DatabaseOperatorFamily,
  DatabasePolicy,
  DatabaseRule,
  DatabaseSchema,
  DatabaseStatistics,
  DatabaseTable,
  DatabaseTransform,
  DatabaseType,
  TableIdentity,
} from "@uncutsql/core";

import { isUserTypeName } from "../codecs/type-name.ts";
import { dropColumn, dropFunctions, dropTables } from "./alterations.ts";
import type { Refusal, Structure } from "./alterations.ts";
import { isUserDataType } from "./data-type.ts";
import { castKey, castText } from "./declared-casts.ts";
import { renameEnums } from "./enum-renames.ts";
import type { EnumRenameMaps } from "./enum-renames.ts";
import { modelUserTypes } from "./enums.ts";
import { maxNameBytes, nameTooLong, relationIdentity } from "./identity.ts";
import { forgetSlot, moveSlot } from "./label-slots.ts";
import { removeClassWithUses } from "./operator-class-uses.ts";
import { dropLooseMembers } from "./operator-family-members.ts";
import { storageKey, typeKey } from "./operator-family-writing.ts";
import { removeOperator } from "./operators.ts";
import { policyParts } from "./policies.ts";
import {
  multirangeIdentity,
  rangeOfMultirange,
  relocatedRange,
  subtypeKey,
} from "./range-types.ts";
import { transformId, transformText, transformUsers } from "./routine-transforms.ts";
import { ruleParts } from "./rules.ts";
import { statisticsExpressions } from "./statistics.ts";
import { ofTypeEntry, ofTypeOf } from "./typed-tables.ts";
import { attributesKey, attributesOf } from "./types.ts";

/** `Structure` with what else can use a type. Externals are those declared so far. */
export interface TypeStructure extends Structure {
  readonly declaredExternalFunctions: DatabaseFunction[];
  readonly declaredExternalTables: DatabaseTable[];
  /** The domains (ADR 0057 Decision 7). */
  readonly domains: Map<string, DatabaseDomain>;
  readonly enums: Map<string, DatabaseEnum>;
  readonly externalEnums: readonly DatabaseEnum[];
  readonly functions: Map<string, DatabaseFunction>;
  /** The composite and shell types (ADR 0057 Decision 5). */
  readonly types: Map<string, DatabaseType>;
}

const label = ({ name, schema }: TableIdentity): string => `${schema}.${name}`;

/** Whether `value` names the type `key`, as a type name of a cast or as a model type. */
const usesType = (value: unknown, key: string): boolean => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  if (!Array.isArray(value) && (isUserTypeName(value) || isUserDataType(value))) {
    const { name, schema } = value as { readonly name: string; readonly schema?: string };
    return tableKey(relationIdentity(schema, name)) === key;
  }
  return Object.values(value).some((item) => usesType(item, key));
};

/** What a user of a type is, for the drop that cascades to it. */
export type TypeUser =
  | {
      readonly column: string;
      readonly dataType: unknown;
      readonly kind: "column";
      readonly table: string;
    }
  | { readonly attribute: string; readonly kind: "attribute"; readonly type: string }
  | { readonly domain: string; readonly kind: "domain" }
  | { readonly function: DatabaseFunction; readonly kind: "externalFunction" }
  | { readonly key: string; readonly kind: "function" }
  | { readonly cast: string; readonly kind: "cast" }
  | { readonly kind: "operator"; readonly operator: string }
  | {
      readonly class: DatabaseOperatorClass;
      readonly family: DatabaseOperatorFamily;
      readonly kind: "operatorClass";
    }
  | { readonly kind: "range"; readonly type: string }
  | { readonly kind: "policy"; readonly policy: DatabasePolicy }
  | { readonly kind: "rule"; readonly rule: DatabaseRule }
  | { readonly kind: "statistics"; readonly statistics: DatabaseStatistics }
  | { readonly kind: "transform"; readonly transform: DatabaseTransform }
  | { readonly kind: "typedTable"; readonly table: string }
  | { readonly key: string; readonly kind: "view" };

/**
 * Each object that can use a type, as messages write it, with the part that would name it and, for
 * a column, a composite type's attribute and a function, what it is.
 */
export function* typeUsers(state: TypeStructure): Generator<readonly [string, unknown, TypeUser?]> {
  for (const [key, table] of state.relations) {
    const of = `table ${label(table.identity)}`;
    const typed = ofTypeOf(table);
    if (typed !== undefined) {
      yield [of, { kind: "composite", ...typed }, { kind: "typedTable", table: key }];
    }
    for (const column of table.columns) {
      yield [
        `column ${column.name} of ${of}`,
        column,
        { column: column.name, dataType: column.dataType, kind: "column", table: key },
      ];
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
    yield [
      `view ${label(view.identity)}`,
      view.query,
      { key: tableKey(view.identity), kind: "view" },
    ];
  }
  for (const trigger of state.triggers.values()) {
    yield [`trigger ${trigger.name} on ${label(trigger.target)}`, trigger.definition];
  }
  for (const policy of state.policies?.values() ?? []) {
    yield [
      `policy ${policy.name} on table ${label(policy.target)}`,
      policyParts(policy),
      { kind: "policy", policy },
    ];
  }
  for (const item of state.statistics?.values() ?? []) {
    yield [
      `statistics object ${label(item.identity)}`,
      statisticsExpressions(item),
      { kind: "statistics", statistics: item },
    ];
  }
  for (const rule of state.rules?.values() ?? []) {
    const on = state.views.has(tableKey(rule.target)) ? "view" : "table";
    yield [
      `rule ${rule.name} on ${on} ${label(rule.target)}`,
      ruleParts(rule),
      { kind: "rule", rule },
    ];
  }
  for (const [key, type] of state.types) {
    for (const attribute of attributesOf(type)) {
      yield [
        `column ${attribute.name} of composite type ${label(type.identity)}`,
        attribute.type,
        { attribute: attribute.name, kind: "attribute", type: key },
      ];
    }
  }
  for (const [key, domain] of state.domains) {
    yield [
      `domain ${label(domain.identity)}`,
      domain.definition["postgresql:type"],
      { domain: key, kind: "domain" },
    ];
  }
  for (const [key, type] of state.types) {
    if (type.kind === "range") {
      yield [
        `range type ${label(type.identity)}`,
        type.definition[subtypeKey],
        { kind: "range", type: key },
      ];
    }
  }
  for (const [key, cast] of state.casts ?? []) {
    yield [
      castText(cast.source, cast.target),
      [cast.source, cast.target],
      { cast: key, kind: "cast" },
    ];
  }
  for (const [key, operator] of state.operators ?? []) {
    yield [
      `operator ${operator.identity.schema}.${operator.identity.name}`,
      [operator.left, operator.right],
      { kind: "operator", operator: key },
    ];
  }
  for (const family of state.operatorFamilies?.values() ?? []) {
    // A class uses its input and storage types; the members of a family alone go with a type.
    for (const item of family.classes ?? []) {
      const where = item.identity.schema === "public" ? "" : `${item.identity.schema}.`;
      yield [
        `operator class ${where}${item.identity.name} for access method ${family.method}`,
        [{ type: item.definition[typeKey] }, { type: item.definition[storageKey] }],
        { class: item, family, kind: "operatorClass" },
      ];
    }
  }
  for (const transform of state.transforms?.values() ?? []) {
    yield [transformText(transform), transform.type, { kind: "transform", transform }];
  }
  for (const [key, fn] of state.functions) {
    yield [
      `function ${label(fn.identity)}`,
      [fn.signature, fn.definition],
      { key, kind: "function" },
    ];
  }
  for (const fn of state.declaredExternalFunctions) {
    yield [
      `external function ${label(fn.identity)}`,
      [fn.signature, fn.definition],
      { function: fn, kind: "externalFunction" },
    ];
  }
}

/** The columns whose type is one of `keys`, in the structure as it is. */
export const columnsUsingTypes = (
  state: TypeStructure,
  keys: readonly string[],
): readonly { readonly column: string; readonly table: TableIdentity }[] =>
  [...state.relations.values()].flatMap((table) =>
    table.columns
      .filter((column) => keys.some((key) => usesType(column.dataType, key)))
      .map((column) => ({ column: column.name, table: table.identity })),
  );

/**
 * `DROP TYPE` of the managed enums, composite and shell types `identities`, all or none. Nothing
 * may use them but one another. With `cascade`, the columns of the type (and what depends on them),
 * the functions that name it and the attributes of other composite types go too (ADR 0057
 * Decision 5.9); another user, such as a default expression, still refuses.
 */
export const dropTypes = (
  state: TypeStructure,
  identities: readonly TableIdentity[],
  cascade = false,
): Refusal | undefined => {
  // A range type goes with its multirange type.
  const multiranges = identities.flatMap((identity) => {
    const found = state.types.get(tableKey(identity));
    return found?.kind === "range" ? [multirangeIdentity(found)] : [];
  });
  const keys = [...new Set([...identities, ...multiranges].map(tableKey))];
  const dropped = new Set(keys);
  const labels = new Map(
    [...identities, ...multiranges].map((identity) => [tableKey(identity), label(identity)]),
  );
  const ranges: TableIdentity[] = [];
  const columns: { readonly column: string; readonly table: string }[] = [];
  const functions = new Map<string, string>();
  const attributes: { readonly attribute: string; readonly type: string }[] = [];
  const typedTables = new Set<string>();
  const externals = new Set<DatabaseFunction>();
  const rules: DatabaseRule[] = [];
  const policies: DatabasePolicy[] = [];
  const statistics: DatabaseStatistics[] = [];
  const transforms: DatabaseTransform[] = [];
  const operators = new Set<string>();
  const casts = new Set<string>();
  const classes: {
    readonly class: DatabaseOperatorClass;
    readonly family: DatabaseOperatorFamily;
  }[] = [];
  for (const key of keys) {
    for (const [user, value, owner] of typeUsers(state)) {
      if (
        !usesType(value, key) ||
        ((owner?.kind === "attribute" || owner?.kind === "range") && dropped.has(owner.type)) ||
        (owner?.kind === "domain" && dropped.has(owner.domain))
      ) {
        continue;
      }
      const reason = `${user} depends on type ${labels.get(key)}`;
      if (!cascade) {
        return { code: "DependentObject", reason };
      }
      // A cascade drops the columns that have the type, not those whose default or constraint names it.
      if (owner?.kind === "column" && usesType(owner.dataType, key)) {
        columns.push(owner);
      } else if (owner?.kind === "attribute") {
        attributes.push(owner);
      } else if (owner?.kind === "range") {
        ranges.push(state.types.get(owner.type)!.identity);
      } else if (owner?.kind === "policy") {
        // The engine drops the policy; it is no column, default or constraint.
        policies.push(owner.policy);
      } else if (owner?.kind === "rule") {
        // The engine drops the rule; it is no column, default or constraint.
        rules.push(owner.rule);
      } else if (owner?.kind === "statistics") {
        // The engine drops the statistics object, as it does a policy.
        statistics.push(owner.statistics);
      } else if (owner?.kind === "cast") {
        // The engine drops the cast that names the type.
        casts.add(owner.cast);
      } else if (owner?.kind === "operator") {
        // The engine drops the operator that has the type as an operand.
        operators.add(owner.operator);
      } else if (owner?.kind === "operatorClass") {
        // The engine drops the class with its members; the members of the family alone stay.
        classes.push(owner);
      } else if (owner?.kind === "transform") {
        // The engine drops the transform, and the routines that use it.
        transforms.push(owner.transform);
      } else if (owner?.kind === "function") {
        functions.set(owner.key, label(state.functions.get(owner.key)!.identity));
      } else if (owner?.kind === "typedTable") {
        typedTables.add(owner.table);
      } else if (owner?.kind === "externalFunction") {
        // The engine drops the function too, as it does the input and output functions of a base type.
        externals.add(owner.function);
      } else {
        return {
          code: "DependentObject",
          reason: `${reason}, and DROP TYPE … CASCADE does not drop it in this model`,
        };
      }
    }
  }
  if (cascade) {
    rules.forEach((rule) => state.rules?.delete(ruleKey(rule)));
    policies.forEach((policy) => state.policies?.delete(policyKey(policy)));
    statistics.forEach((item) => state.statistics?.delete(statisticsKey(item)));
    if (state.operators !== undefined) {
      operators.forEach((key) => removeOperator(state.operators!, key));
    }
    casts.forEach((key) => state.casts?.delete(key));
    for (const { class: item, family } of classes) {
      removeClassWithUses(state, operatorFamilyKey(family), item.identity);
    }
    for (const transform of transforms) {
      state.transforms?.delete(transformId(transform.type, transform.language));
      for (const fn of transformUsers(state.functions.values(), transform)) {
        functions.set(functionKey(fn), label(fn.identity));
      }
    }
    for (const { column, table } of columns) {
      // A typed table goes whole, with the columns it takes from the type.
      if (typedTables.has(table) || !state.relations.has(table)) {
        continue;
      }
      const refused = dropColumn(state, table, column, true, true);
      if (refused !== undefined) {
        return refused;
      }
    }
    const droppedTables =
      typedTables.size > 0 ? dropTables(state, [...typedTables], true) : undefined;
    if (droppedTables !== undefined) {
      return droppedTables;
    }
    const refused = functions.size > 0 ? dropFunctions(state, functions, true) : undefined;
    if (refused !== undefined) {
      return refused;
    }
    // A range type that uses the type goes with what depends on it.
    const refusedRanges = ranges.length > 0 ? dropTypes(state, ranges, true) : undefined;
    if (refusedRanges !== undefined) {
      return refusedRanges;
    }
    state.declaredExternalFunctions.splice(
      0,
      Infinity,
      ...state.declaredExternalFunctions.filter((fn) => !externals.has(fn)),
    );
    for (const { attribute, type } of attributes) {
      const found = state.types.get(type);
      if (found !== undefined) {
        state.types.set(type, {
          ...found,
          definition: {
            ...found.definition,
            [attributesKey]: attributesOf(found).filter(
              (item) => item.name !== attribute,
            ) as unknown as (typeof found.definition)[string],
          },
        });
      }
    }
  }
  // A member of a family alone goes with the types it names, with or without `cascade`.
  const names = (member: { readonly left?: unknown; readonly right?: unknown }) =>
    keys.some((key) => usesType(member.left, key) || usesType(member.right, key));
  dropLooseMembers(state.operatorFamilies, state.accessMethods ?? new Map(), {
    function: names,
    operator: names,
  });
  for (const key of keys) {
    state.enums.delete(key);
    state.types.delete(key);
    forgetSlot(state.comments, JSON.stringify(["enum", key]));
    forgetSlot(state.comments, JSON.stringify(["type", key]));
  }
  return undefined;
};

const moveComment = (state: Structure, kind: string, from: string, to: string) =>
  moveSlot(state.comments, JSON.stringify([kind, from]), JSON.stringify([kind, to]));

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
      domains: [...state.domains.values()],
      enums: [...state.enums.values()],
      externals: {
        functions: state.declaredExternalFunctions,
        tables: state.declaredExternalTables,
      },
      functions: [...state.functions.values()],
      ...(state.casts === undefined ? {} : { casts: [...state.casts.values()] }),
      operatorFamilies: [...(state.operatorFamilies?.values() ?? [])],
      policies: [...(state.policies?.values() ?? [])],
      rules: [...(state.rules?.values() ?? [])],
      statistics: [...(state.statistics?.values() ?? [])],
      tables: [...state.relations].map(([key, table]) => {
        const indexes = state.tableIndexes.get(key);
        return indexes === undefined ? table : { ...table, indexes };
      }),
      triggers: [...state.triggers.values()],
      types: [...state.types.values()],
      views: [...state.views.values()],
    }),
    renames,
  );
  if (state.casts !== undefined) {
    // The types of a cast, and of its function's arguments, follow a rename.
    const renamed = model.casts ?? [];
    state.casts.clear();
    renamed.forEach((item) => state.casts!.set(castKey(item), item));
  }
  if (state.operatorFamilies !== undefined) {
    // The types of the members and classes follow; the families keep their keys.
    const familyKeys = [...state.operatorFamilies.keys()];
    refill(
      state.operatorFamilies,
      (model.operatorFamilies ?? []).map((family, at) => [familyKeys[at]!, family]),
    );
  }
  if (state.rules !== undefined) {
    const ruleKeys = [...state.rules.keys()];
    refill(
      state.rules,
      (model.rules ?? []).map((rule, at) => [ruleKeys[at]!, rule]),
    );
  }
  if (state.policies !== undefined) {
    const policyKeys = [...state.policies.keys()];
    refill(
      state.policies,
      (model.policies ?? []).map((policy, at) => [policyKeys[at]!, policy]),
    );
  }
  if (state.statistics !== undefined) {
    const statisticsKeys = [...state.statistics.keys()];
    refill(
      state.statistics,
      (model.statistics ?? []).map((item, at) => [statisticsKeys[at]!, item]),
    );
  }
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
  refill(
    state.types,
    model.types!.map((item) => [tableKey(item.identity), item]),
  );
  refill(
    state.domains,
    model.domains!.map((item) => [tableKey(item.identity), item]),
  );
  state.declaredExternalTables.splice(0, Infinity, ...model.externals!.tables!);
  state.declaredExternalFunctions.splice(0, Infinity, ...model.externals!.functions!);
  // A typed table records its type by name, which is no type reference of the model.
  for (const [key, table] of state.relations) {
    const of = ofTypeOf(table);
    const from = of === undefined ? undefined : tableKey(relationIdentity(of.schema, of.name));
    const name = from === undefined ? undefined : renames.enums?.get(from);
    const to = from === undefined ? undefined : renames.moves?.get(from);
    if (of !== undefined && (name !== undefined || to !== undefined)) {
      state.relations.set(key, {
        ...table,
        options: {
          ...table.options,
          ...ofTypeEntry({ name: to?.name ?? name ?? of.name, schema: to?.schema ?? of.schema }),
        },
      });
    }
  }
};

/** What already has the type name `identity`: a type, or a relation through its row type. */
const typeNameHolder = (state: TypeStructure, identity: TableIdentity): string | undefined => {
  const key = tableKey(identity);
  if (
    state.enums.has(key) ||
    state.domains.has(key) ||
    state.types.has(key) ||
    rangeOfMultirange(state.types.values(), key) !== undefined
  ) {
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

/**
 * `ALTER TYPE … RENAME TO` and `SET SCHEMA`, which every user of the type follows: `to` is the
 * identity the type takes. A range type keeps its multirange type, as PostgreSQL does.
 */
export const relocateType = (
  state: TypeStructure,
  identity: TableIdentity,
  to: TableIdentity,
): Refusal | undefined => {
  const moved = tableKey(identity) !== tableKey(to);
  if (to.schema === identity.schema && nameTooLong(to.name)) {
    return tooLong("NameTooLong", "name", to.name);
  }
  const holder = typeNameHolder(state, to);
  if (holder !== undefined) {
    return to.schema === identity.schema
      ? { code: "DuplicateType", reason: `the name is taken by ${holder}` }
      : {
          code: "DuplicateType",
          reason: `type ${JSON.stringify(to.name)} already exists in schema ${JSON.stringify(to.schema)}`,
        };
  }
  const key = tableKey(identity);
  const range = state.types.get(key);
  const target = { name: to.name, schema: to.schema! };
  carry(state, { moves: new Map([[key, target]]) });
  if (range?.kind === "range") {
    state.types.set(tableKey(to), relocatedRange(range, to));
  }
  if (moved) {
    moveComment(state, state.types.has(tableKey(to)) ? "type" : "enum", key, tableKey(to));
    // A domain holds its comment itself, but its labels are held apart.
    moveComment(state, "domain", key, tableKey(to));
  }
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
