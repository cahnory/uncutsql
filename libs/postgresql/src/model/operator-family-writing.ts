import { operatorClassKey, operatorFamilyKey } from "@uncutsql/core";
import type { DatabaseAccessMethod, DatabaseOperatorFamily, SchemaValue } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import type { ClassItem } from "../codecs/operator-class.ts";
import type { Statement } from "../codecs/schema.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { typeSyntax } from "./functions.ts";
import { ownerOption } from "./identity.ts";
import { ownershipOf } from "./operator-family-ownership.ts";

// The model form of operator families and classes and its statements (see `operator-families.ts`).

export const operatorsKey = "postgresql:operators";
export const functionsKey = "postgresql:functions";
export const typeKey = "postgresql:type";
export const classDefaultKey = "postgresql:default";
export const storageKey = "postgresql:storage";

export type FamilyValue = { readonly [key: string]: SchemaValue };

/** The members of a model object, as the replay and the writer read them. */
export interface ModelOperatorMember extends FamilyValue {
  readonly left: SchemaValue;
  readonly operator: { readonly name: string; readonly schema: string };
  readonly orderFamily?: { readonly name: string; readonly schema: string };
  readonly right: SchemaValue;
  readonly strategy: number;
}
export interface ModelFunctionMember extends FamilyValue {
  readonly function: {
    readonly arguments: readonly SchemaValue[];
    readonly name: string;
    readonly schema: string;
  };
  readonly left?: SchemaValue;
  readonly right?: SchemaValue;
  readonly support: number;
}

export const list = <T>(definition: FamilyValue, key: string): readonly T[] => {
  const found = definition[key];
  return Array.isArray(found) ? (found as readonly T[]) : [];
};

const sortMembers = <T extends { readonly left?: SchemaValue; readonly right?: SchemaValue }>(
  members: readonly T[],
  number: (member: T) => number,
): readonly T[] =>
  members.toSorted(
    (a, b) =>
      number(a) - number(b) ||
      compareCodePoints(JSON.stringify(a.left ?? null), JSON.stringify(b.left ?? null)) ||
      compareCodePoints(JSON.stringify(a.right ?? null), JSON.stringify(b.right ?? null)),
  );

export const withMembers = (
  definition: FamilyValue,
  operators: readonly ModelOperatorMember[],
  functions: readonly ModelFunctionMember[],
): FamilyValue => {
  const { [functionsKey]: _f, [operatorsKey]: _o, ...rest } = definition;
  return {
    ...rest,
    ...(operators.length === 0
      ? {}
      : { [operatorsKey]: sortMembers(operators, (m) => m.strategy) as unknown as SchemaValue }),
    ...(functions.length === 0
      ? {}
      : { [functionsKey]: sortMembers(functions, (m) => m.support) as unknown as SchemaValue }),
  };
};

/** The families in the model's order, with their classes sorted. */
export const orderOperatorFamilies = (
  families: readonly DatabaseOperatorFamily[],
): readonly DatabaseOperatorFamily[] =>
  families
    .map((family) =>
      family.classes === undefined || family.classes.length === 0
        ? family
        : {
            ...family,
            classes: family.classes.toSorted((a, b) =>
              compareCodePoints(
                operatorClassKey(family.method, a),
                operatorClassKey(family.method, b),
              ),
            ),
          },
    )
    .toSorted((a, b) => compareCodePoints(operatorFamilyKey(a), operatorFamilyKey(b)));

/** The key a model type has for `typeSyntax`. */
const syntax = (value: unknown): TypeName | undefined => typeSyntax(value) as TypeName | undefined;

const operandPair = (member: { readonly left?: SchemaValue; readonly right?: SchemaValue }) => {
  const left = member.left === undefined ? undefined : syntax(member.left);
  const right = member.right === undefined ? undefined : syntax(member.right);
  return left === undefined || right === undefined
    ? undefined
    : ([{ type: left }, { type: right }] as const);
};

const itemsOf = (definition: FamilyValue): readonly ClassItem[] | undefined => {
  const items: ClassItem[] = [];
  for (const member of list<ModelOperatorMember>(definition, operatorsKey)) {
    const types = operandPair(member);
    if (types === undefined || typeof member.strategy !== "number") {
      return undefined;
    }
    items.push({
      kind: "operator",
      number: member.strategy,
      operator: { name: member.operator.name, schema: member.operator.schema },
      ...(member.orderFamily === undefined
        ? {}
        : { orderBy: { name: member.orderFamily.name, schema: member.orderFamily.schema } }),
      types,
    });
  }
  for (const member of list<ModelFunctionMember>(definition, functionsKey)) {
    const args = member.function.arguments.map(syntax);
    if (args.some((type) => type === undefined) || typeof member.support !== "number") {
      return undefined;
    }
    const types = member.left === undefined ? undefined : operandPair(member);
    if (member.left !== undefined && types === undefined) {
      return undefined;
    }
    items.push({
      function: {
        arguments: args.map((type) => ({ type: type! })),
        name: member.function.name,
        schema: member.function.schema,
      },
      kind: "function",
      number: member.support,
      ...(types === undefined ? {} : { types }),
    });
  }
  return items;
};

/**
 * The statements that write `families` (ADR 0073 Decision 4): every family, then every class with the
 * members it was created with (without `FAMILY` when its family has its schema and name), then the
 * loose members as `ALTER OPERATOR FAMILY … ADD`, then the owners. A class that holds no member and
 * no storage type, as the engine's catalog gives when all its members belong to its family, is written
 * with the loose members of its family that have its input type on the left and that `accessMethods`
 * say its own statement would not own: PostgreSQL puts them in the family whichever statement writes
 * them. Classes are taken in written order, the first one borrows them. A definition that is not the
 * model of this dialect, or a class the statements cannot rebuild, is `{ error }`.
 */
export const operatorFamilyStatements = (
  families: readonly DatabaseOperatorFamily[],
  accessMethods: ReadonlyMap<string, DatabaseAccessMethod>,
): { readonly error: string } | { readonly statements: readonly Statement[] } => {
  const ordered = orderOperatorFamilies(families);
  const created: Statement[] = [];
  const classes: Statement[] = [];
  const loose: Statement[] = [];
  const owners: Statement[] = [];
  for (const family of ordered) {
    const { identity } = family;
    const where = { name: identity.name, schema: identity.schema! };
    const bad = (what: string) => ({
      error: `Operator family ${identity.name} has ${what} PostgreSQL does not represent`,
    });
    if (identity.schema === undefined) {
      return bad("an identity");
    }
    created.push({ _tag: "CreateOperatorFamily", ...where, method: family.method });
    const owner = family.definition[ownerOption];
    if (owner !== undefined && typeof owner !== "string") {
      return bad("an owner");
    }
    const own = itemsOf(family.definition);
    if (own === undefined) {
      return bad("members");
    }
    // The loose members of the family that no empty class borrows.
    let operators = list<ModelOperatorMember>(family.definition, operatorsKey);
    let functions = list<ModelFunctionMember>(family.definition, functionsKey);
    const classStatements: Statement[] = [];
    if (typeof owner === "string") {
      owners.push({
        _tag: "AlterOperatorFamilyOwner",
        ...where,
        method: family.method,
        role: owner,
      });
    }
    for (const item of family.classes ?? []) {
      const type = syntax(item.definition[typeKey]);
      const storage =
        item.definition[storageKey] === undefined ? undefined : syntax(item.definition[storageKey]);
      const members = itemsOf(item.definition);
      const itemOwner = item.definition[ownerOption];
      if (
        item.identity.schema === undefined ||
        type === undefined ||
        members === undefined ||
        (item.definition[storageKey] !== undefined && storage === undefined) ||
        (itemOwner !== undefined && typeof itemOwner !== "string") ||
        (item.definition[classDefaultKey] !== undefined &&
          item.definition[classDefaultKey] !== true)
      ) {
        return {
          error: `Operator class ${item.identity.name} has a definition PostgreSQL does not represent`,
        };
      }
      let borrowed: readonly ClassItem[] = [];
      if (members.length === 0 && storage === undefined) {
        const owns = ownershipOf(family.method, item.definition[typeKey], accessMethods);
        const onType = (left: SchemaValue | undefined) =>
          JSON.stringify(left ?? null) === JSON.stringify(item.definition[typeKey] ?? null);
        const takenOperators = operators.filter(
          (member) => onType(member.left) && !owns.operator(member),
        );
        const takenFunctions = functions.filter(
          (member) => onType(member.left) && !owns.function(member),
        );
        operators = operators.filter((member) => !takenOperators.includes(member));
        functions = functions.filter((member) => !takenFunctions.includes(member));
        borrowed = itemsOf(withMembers({}, takenOperators, takenFunctions)) ?? [];
      }
      const all: ClassItem[] = [
        ...members,
        ...borrowed,
        ...(storage === undefined ? [] : [{ kind: "storage" as const, type: { type: storage } }]),
      ];
      if (all.length === 0) {
        return {
          error: `Operator class ${item.identity.name} has no member and no storage type, which no statement creates`,
        };
      }
      const same = item.identity.schema === identity.schema && item.identity.name === identity.name;
      classStatements.push({
        _tag: "CreateOperatorClass",
        ...(item.definition[classDefaultKey] === true ? { default: true as const } : {}),
        ...(same ? {} : { family: where }),
        items: all,
        method: family.method,
        name: item.identity.name,
        schema: item.identity.schema,
        type: { type },
      });
      if (typeof itemOwner === "string") {
        owners.push({
          _tag: "AlterOperatorClassOwner",
          method: family.method,
          name: item.identity.name,
          role: itemOwner,
          schema: item.identity.schema,
        });
      }
    }
    classes.push(...classStatements);
    const rest = itemsOf(withMembers({}, operators, functions)) ?? [];
    if (rest.length > 0) {
      loose.push({ _tag: "AlterOperatorFamilyAdd", ...where, items: rest, method: family.method });
    }
  }
  return { statements: [...created, ...classes, ...loose, ...owners] };
};
