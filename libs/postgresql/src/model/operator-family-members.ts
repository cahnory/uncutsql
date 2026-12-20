import type {
  DatabaseAccessMethod,
  DatabaseFunction,
  DatabaseOperator,
  DatabaseOperatorClass,
  DatabaseOperatorFamily,
  SchemaValue,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { DataType } from "./data-type.ts";
import { ownershipOf } from "./operator-family-ownership.ts";
import {
  functionsKey,
  list,
  operatorsKey,
  typeKey,
  withMembers,
} from "./operator-family-writing.ts";
import type { ModelFunctionMember, ModelOperatorMember } from "./operator-family-writing.ts";
import { resolutionType } from "./type-resolution.ts";

// What the members of a class belong to is in `operator-family-ownership.ts` (ADR 0073 Decision 2.6).

type Accessing = ReadonlyMap<string, DatabaseAccessMethod>;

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
  const owns = ownershipOf(family.method, item.definition[typeKey], accessMethods);
  const operators = list<ModelOperatorMember>(item.definition, operatorsKey);
  const functions = list<ModelFunctionMember>(item.definition, functionsKey);
  return {
    looseFunctions: functions.filter((member) => !owns.function(member)),
    looseOperators: operators.filter((member) => !owns.operator(member)),
    ownedFunctions: functions.filter(owns.function),
    ownedOperators: operators.filter(owns.operator),
  };
};

const memberKey = (member: unknown): string => JSON.stringify(member);

/**
 * The families as the driver reads them from the engine: a class keeps the members it owns, and the
 * members that belong to the family alone move into the family's lists, deduplicated and sorted as
 * the model sorts them.
 */
export const canonicalMembers = (
  families: readonly DatabaseOperatorFamily[],
  accessMethods: Accessing,
): readonly DatabaseOperatorFamily[] =>
  families.map((family) => {
    if (family.classes === undefined || family.classes.length === 0) {
      return family;
    }
    const operators = [...list<ModelOperatorMember>(family.definition, operatorsKey)];
    const functions = [...list<ModelFunctionMember>(family.definition, functionsKey)];
    const classes = family.classes.map((item) => {
      const split = splitClass(family, item, accessMethods);
      operators.push(...split.looseOperators);
      functions.push(...split.looseFunctions);
      return {
        ...item,
        definition: withMembers(item.definition, split.ownedOperators, split.ownedFunctions),
      };
    });
    const unique = <T>(members: readonly T[]): readonly T[] => [
      ...new Map(members.map((member) => [memberKey(member), member])).values(),
    ];
    return {
      ...family,
      classes,
      definition: withMembers(family.definition, unique(operators), unique(functions)),
    };
  });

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
