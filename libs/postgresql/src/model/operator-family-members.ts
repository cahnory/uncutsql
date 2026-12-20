import type {
  DatabaseAccessMethod,
  DatabaseFunction,
  DatabaseOperator,
  DatabaseOperatorClass,
  DatabaseOperatorFamily,
  SchemaValue,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { builtinAccessMethods } from "./builtin-catalog.ts";
import type { DataType } from "./data-type.ts";
import {
  functionsKey,
  list,
  operatorsKey,
  typeKey,
  withMembers,
} from "./operator-family-writing.ts";
import type { ModelFunctionMember, ModelOperatorMember } from "./operator-family-writing.ts";
import { resolutionType } from "./type-resolution.ts";

/*
 * What the members of operator families and classes depend on (ADR 0073 Decision 2.6), as
 * PostgreSQL 18.7 records it in `pg_depend` (checked natively, `tests/native/operator-classes.ts`):
 *
 * - A member that `CREATE OPERATOR CLASS` creates with the class's input type on both sides belongs to
 *   the class (`INTERNAL`) and uses its operator or function (`NORMAL`): dropping the operator or
 *   function is refused, and with `CASCADE` drops the whole class. For operators this holds in
 *   btree, hash, BRIN and the index methods declared with their handlers, not in GiST, GIN and
 *   SP-GiST, whose operators belong to the family. A support function belongs to the class
 *   whatever the method.
 * - Every other member (cross-type, `ALTER OPERATOR FAMILY … ADD`, an options function without
 *   types, an ordering operator) belongs to the family and has an `AUTO` dependency on its operator,
 *   function, types and sort family: it goes with any of them, with or without `CASCADE`, and
 *   `DROP OPERATOR CLASS` leaves it in the family.
 */

type Accessing = ReadonlyMap<string, DatabaseAccessMethod>;

/** The methods whose operators belong to the family, not to the class. */
const familyOnlyMethods: ReadonlySet<string> = new Set(["gin", "gist", "spgist"]);

/** Whether the operators a class of `method` creates belong to the class. */
const classOwnsOperators = (method: string, accessMethods: Accessing): boolean => {
  const builtin = builtinAccessMethods().find((item) => item.name === method);
  const handler = accessMethods.get(method)?.definition["postgresql:handler"];
  const like =
    builtin?.name ??
    (isRecord(handler) && handler["schema"] === "pg_catalog"
      ? builtinAccessMethods().find(
          (item) => item.type === "index" && item.handler === handler["name"],
        )?.name
      : undefined);
  return like === undefined || !familyOnlyMethods.has(like);
};

const same = (a: SchemaValue | undefined, b: SchemaValue | undefined): boolean =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const typeOf = (type: SchemaValue | undefined): string | undefined =>
  isRecord(type) ? resolutionType(type as unknown as DataType) : undefined;

/** The members of a class, split by what they belong to. */
interface Split {
  readonly looseFunctions: readonly ModelFunctionMember[];
  readonly looseOperators: readonly ModelOperatorMember[];
  readonly ownedFunctions: readonly ModelFunctionMember[];
  readonly ownedOperators: readonly ModelOperatorMember[];
}

const splitClass = (
  family: DatabaseOperatorFamily,
  item: DatabaseOperatorClass,
  accessMethods: Accessing,
): Split => {
  const type = item.definition[typeKey];
  const owns = classOwnsOperators(family.method, accessMethods);
  const operators = list<ModelOperatorMember>(item.definition, operatorsKey);
  const functions = list<ModelFunctionMember>(item.definition, functionsKey);
  const ownedOperator = (member: ModelOperatorMember) =>
    owns && member.orderFamily === undefined && same(member.left, type) && same(member.right, type);
  const ownedFunction = (member: ModelFunctionMember) =>
    member.left !== undefined && same(member.left, type) && same(member.right, type);
  return {
    looseFunctions: functions.filter((member) => !ownedFunction(member)),
    looseOperators: operators.filter((member) => !ownedOperator(member)),
    ownedFunctions: functions.filter(ownedFunction),
    ownedOperators: operators.filter(ownedOperator),
  };
};

/** The function `reference` names, among the signatures of declared functions. */
export const isMemberFunction = (
  fn: Pick<DatabaseFunction, "identity" | "name" | "signature">,
  reference: ModelFunctionMember["function"],
): boolean =>
  reference.name === fn.name &&
  reference.schema === fn.identity.schema &&
  reference.arguments.length === fn.signature.length &&
  reference.arguments.every((type, at) => typeOf(type) === typeOf(fn.signature[at] as SchemaValue));

/** Whether the operator `reference` names, with its operand types, is the declared `operator`. */
export const isMemberOperator = (
  operator: Pick<DatabaseOperator, "identity" | "left" | "right">,
  member: ModelOperatorMember,
): boolean =>
  member.operator.name === operator.identity.name &&
  member.operator.schema === operator.identity.schema &&
  typeOf(member.left) === typeOf(operator.left) &&
  typeOf(member.right) === typeOf(operator.right);

/** A class that owns members, with those that name what is looked up. */
export interface OwnedUse {
  readonly class: DatabaseOperatorClass;
  readonly family: DatabaseOperatorFamily;
}

/** The classes with a member of their own (`INTERNAL`) that `test` selects, each once. */
export const classesOwning = (
  families: Iterable<DatabaseOperatorFamily> | undefined,
  accessMethods: Accessing,
  test: {
    readonly function?: (member: ModelFunctionMember) => boolean;
    readonly operator?: (member: ModelOperatorMember) => boolean;
  },
): readonly OwnedUse[] => {
  const found: OwnedUse[] = [];
  for (const family of families ?? []) {
    for (const item of family.classes ?? []) {
      const split = splitClass(family, item, accessMethods);
      if (
        (test.function !== undefined && split.ownedFunctions.some(test.function)) ||
        (test.operator !== undefined && split.ownedOperators.some(test.operator))
      ) {
        found.push({ class: item, family });
      }
    }
  }
  return found;
};

/**
 * The family without the class `item`: the members that belong to the family alone stay in it, as
 * PostgreSQL leaves them.
 */
export const withoutClass = (
  family: DatabaseOperatorFamily,
  item: DatabaseOperatorClass,
  accessMethods: Accessing,
): DatabaseOperatorFamily => {
  const split = splitClass(family, item, accessMethods);
  const classes = (family.classes ?? []).filter((other) => other !== item);
  if (split.looseOperators.length === 0 && split.looseFunctions.length === 0) {
    return { ...family, classes };
  }
  return {
    ...family,
    classes,
    definition: withMembers(
      family.definition,
      [...list<ModelOperatorMember>(family.definition, operatorsKey), ...split.looseOperators],
      [...list<ModelFunctionMember>(family.definition, functionsKey), ...split.looseFunctions],
    ),
  };
};

/** Drops the class `identity` of the family `key` from `families`, as `withoutClass` does. */
export const removeClass = (
  families: Map<string, DatabaseOperatorFamily> | undefined,
  accessMethods: Accessing,
  key: string,
  identity: DatabaseOperatorClass["identity"],
): void => {
  const family = families?.get(key);
  const found = family?.classes?.find(
    (item) => item.identity.name === identity.name && item.identity.schema === identity.schema,
  );
  if (family !== undefined && found !== undefined) {
    families?.set(key, withoutClass(family, found, accessMethods));
  }
};

/**
 * Removes from `families` the members that belong to a family alone and that `gone` selects: they
 * have an `AUTO` dependency on what they name, so they go with it. A member a class owns stays: it
 * refuses the drop, or goes with its class.
 */
export const dropLooseMembers = (
  families: Map<string, DatabaseOperatorFamily> | undefined,
  accessMethods: Accessing,
  gone: {
    readonly function?: (member: ModelFunctionMember) => boolean;
    readonly operator?: (member: ModelOperatorMember) => boolean;
  },
): void => {
  const dropsFunction = gone.function ?? (() => false);
  const dropsOperator = gone.operator ?? (() => false);
  for (const [key, family] of families ?? []) {
    let changed = false;
    const settle = (
      definition: DatabaseOperatorFamily["definition"],
      owned: Split | undefined,
    ): DatabaseOperatorFamily["definition"] => {
      const operators = list<ModelOperatorMember>(definition, operatorsKey);
      const functions = list<ModelFunctionMember>(definition, functionsKey);
      const keepOperator = (member: ModelOperatorMember) =>
        owned?.ownedOperators.includes(member) === true || !dropsOperator(member);
      const keepFunction = (member: ModelFunctionMember) =>
        owned?.ownedFunctions.includes(member) === true || !dropsFunction(member);
      const nextOperators = operators.filter(keepOperator);
      const nextFunctions = functions.filter(keepFunction);
      if (nextOperators.length === operators.length && nextFunctions.length === functions.length) {
        return definition;
      }
      changed = true;
      return withMembers(definition, nextOperators, nextFunctions);
    };
    const definition = settle(family.definition, undefined);
    const classes = (family.classes ?? []).map((item) => {
      const next = settle(item.definition, splitClass(family, item, accessMethods));
      return next === item.definition ? item : { ...item, definition: next };
    });
    if (changed) {
      families?.set(key, { ...family, classes, definition });
    }
  }
};

/** The members of `family` rewritten by `rewrite`, wherever they are; the same object when unchanged. */
const rewriteMembers = (
  family: DatabaseOperatorFamily,
  rewrite: {
    readonly function?: (member: ModelFunctionMember) => ModelFunctionMember;
    readonly operator?: (member: ModelOperatorMember) => ModelOperatorMember;
  },
): DatabaseOperatorFamily => {
  const settle = (
    definition: DatabaseOperatorFamily["definition"],
  ): DatabaseOperatorFamily["definition"] => {
    const operators = list<ModelOperatorMember>(definition, operatorsKey);
    const functions = list<ModelFunctionMember>(definition, functionsKey);
    const nextOperators = operators.map(rewrite.operator ?? ((member) => member));
    const nextFunctions = functions.map(rewrite.function ?? ((member) => member));
    return nextOperators.every((member, at) => member === operators[at]) &&
      nextFunctions.every((member, at) => member === functions[at])
      ? definition
      : withMembers(definition, nextOperators, nextFunctions);
  };
  const definition = settle(family.definition);
  const classes = (family.classes ?? []).map((item) => {
    const next = settle(item.definition);
    return next === item.definition ? item : { ...item, definition: next };
  });
  return definition === family.definition &&
    classes.every((item, at) => item === family.classes?.[at])
    ? family
    : { ...family, classes, definition };
};

/** The families with the members that name the function `from` naming `to`, which replaces it. */
export const followFunction = (
  families: Map<string, DatabaseOperatorFamily>,
  from: DatabaseFunction,
  to: DatabaseFunction,
): void => {
  for (const [key, family] of families) {
    const next = rewriteMembers(family, {
      function: (member) =>
        isMemberFunction(from, member.function)
          ? {
              ...member,
              function: { ...member.function, name: to.name, schema: to.identity.schema! },
            }
          : member,
    });
    if (next !== family) {
      families.set(key, next);
    }
  }
};

/** The families with the members that name the operator `from` naming it in `schema`. */
export const followOperator = (
  families: Map<string, DatabaseOperatorFamily>,
  from: DatabaseOperator,
  schema: string,
): void => {
  for (const [key, family] of families) {
    const next = rewriteMembers(family, {
      operator: (member) =>
        isMemberOperator(from, member)
          ? { ...member, operator: { ...member.operator, schema } }
          : member,
    });
    if (next !== family) {
      families.set(key, next);
    }
  }
};

/** Removes the members that name the sort family `sort`: they depend on it with `AUTO`. */
export const withoutSortFamily = (
  families: Map<string, DatabaseOperatorFamily>,
  accessMethods: Accessing,
  sort: DatabaseOperatorFamily,
): void =>
  dropLooseMembers(families, accessMethods, {
    operator: (member) =>
      member.orderFamily?.name === sort.identity.name &&
      member.orderFamily.schema === sort.identity.schema,
  });
